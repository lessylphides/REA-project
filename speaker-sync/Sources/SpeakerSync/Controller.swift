import AVFoundation
import AppKit
import CoreAudio
import Observation
import SyncCore

/// 앰프와 함께 울릴 떨어진 스피커. 블루투스로 직접 붙이거나, 같은 와이파이의 에어플레이 스피커로 보내거나,
/// 맥북 이어폰 구멍에서 스피커의 AUX로 선을 잇는다.
enum Remote: Equatable, Identifiable {
    case bluetooth(AudioDevice)
    case airplay(AirPlayDevice)
    case line(AudioDevice)

    var uid: String {
        switch self {
        case .bluetooth(let device), .line(let device): device.uid
        case .airplay(let device): device.uid
        }
    }
    var id: String { uid }
    var name: String {
        switch self {
        case .bluetooth(let device): "\(device.name) (블루투스)"
        case .airplay(let device): "\(device.name) (에어플레이)"
        case .line(let device): "\(device.name) (이어폰 구멍 · AUX 선)"
        }
    }
    /// 이 값이 달라지면 엔진을 새로 시작해야 한다. 다시 연결된 블루투스 장치는 번호가 바뀌고, 샘플레이트가 달라질 수도 있다.
    /// 선으로 이은 출력은 엔진이 샘플레이트를 앰프에 맞춰 바꾸므로 샘플레이트를 넣지 않는다(넣으면 끝없이 다시 시작한다).
    var signature: String {
        switch self {
        case .bluetooth(let device): "bluetooth|\(device.id)|\(device.sampleRate)"
        case .airplay(let device): device.uid
        case .line(let device): "line|\(device.id)"
        }
    }
    var lineDevice: AudioDevice? { if case .line(let device) = self { device } else { nil } }
}

/// 장치 연결 상태를 지켜보면서 엔진을 켜고 끄고, 측정 결과를 저장한다.
@MainActor @Observable
final class Controller {
    enum Phase: Equatable { case off, waiting(String), starting, running, calibrating }

    private(set) var phase = Phase.off
    private(set) var problem: String?
    private(set) var devices: [AudioDevice] = []
    private(set) var airplayDevices: [AirPlayDevice] = []
    private(set) var delayMs = 0.0
    private(set) var isCalibrated = false
    /// 지금 쓰는 스피커 조합을 마지막으로 측정한 때.
    private(set) var lastMeasured: Date?
    /// 마지막 측정에서 스피커별로 잰 값들. 잘 안 될 때 원인을 찾는 데 쓴다.
    private(set) var report = ""
    private(set) var defaultOutput = HAL.defaultOutput
    private(set) var hearsAudio = false

    private(set) var enabled = UserDefaults.standard.bool(forKey: "enabled")
    var calibrateOnConnect = UserDefaults.standard.bool(forKey: "calibrateOnConnect") {
        didSet { UserDefaults.standard.set(calibrateOnConnect, forKey: "calibrateOnConnect") }
    }

    /// 에어플레이 스피커 음량(dB, -30...0). 에어플레이는 보내는 쪽이 음량을 정한다.
    var airplayVolume = UserDefaults.standard.object(forKey: "airplayVolume") as? Double ?? -15 {
        didSet { UserDefaults.standard.set(airplayVolume, forKey: "airplayVolume") }
    }

    private var engine: (any SyncOutput)?
    private var engineSignature = ""
    private var browser: AirPlayBrowser?
    private var watchdog: Timer?
    /// Core Audio 호출은 몇 초씩 걸릴 수 있어 화면과 분리한다. 순서가 중요하므로 직렬 큐를 쓴다.
    private let work = DispatchQueue(label: "local.rea.speakersync.audio")
    private var pendingRefresh: Task<Void, Never>?

    init() {
        observe(kAudioHardwarePropertyDevices)
        observe(kAudioHardwarePropertyDefaultOutputDevice)
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in MainActor.assumeIsolated { self?.restart() } }
        NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let engine = self.engine else { return }
                self.work.sync { engine.stop() }
            }
        }
        browser = AirPlayBrowser { [weak self] found in
            MainActor.assumeIsolated {
                guard let self, found != self.airplayDevices else { return }
                self.airplayDevices = found
                self.refreshSoon()
            }
        }
        // 에어플레이 연결이 끊기면 다시 잇는다.
        watchdog = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, let failure = self.engine?.failure, self.phase == .running else { return }
                self.restart()
                self.problem = failure
            }
        }
        refresh()
    }

    // MARK: 장치 선택

    /// 마샬 쪽으로 고른 이어폰 구멍은 앰프 목록에서 뺀다. 같은 출력이 양쪽에 잡히면 안 된다.
    var wiredChoices: [AudioDevice] {
        let line = remote?.lineDevice?.uid
        return devices.filter { $0.hasOutput && !$0.isBluetooth && !$0.isAggregate && $0.uid != line }
    }
    /// 맥북 내장 출력(이어폰 구멍). 앰프로 직접 고른 출력은 마샬 목록에서 뺀다.
    private var lineChoices: [AudioDevice] {
        let amplifier = UserDefaults.standard.string(forKey: "wired")
        return devices.filter { $0.hasOutput && $0.isBuiltIn && $0.uid != amplifier }
    }
    var remoteChoices: [Remote] {
        devices.filter { $0.hasOutput && $0.isBluetooth }.map(Remote.bluetooth) + lineChoices.map(Remote.line)
            + airplayDevices.map(Remote.airplay)
    }

    var wired: AudioDevice? {
        let choices = wiredChoices
        if let uid = UserDefaults.standard.string(forKey: "wired") { return choices.first { $0.uid == uid } }
        if let found = choices.first(where: { $0.id == defaultOutput })
            ?? choices.first(where: { $0.uid == "BuiltInHeadphoneOutputDevice" })
        {
            return found
        }
        // 이어폰 구멍에 선을 꽂으면 macOS가 기본 출력을 그쪽으로 바꾸곤 한다. 그때는 남은 외장 출력(CD50n)을 앰프로 본다.
        return remote?.lineDevice == nil ? nil : choices.first { !$0.isBuiltIn }
    }
    /// 고른 적이 없으면 연결된 블루투스 스피커를 쓴다. 에어플레이 스피커는 직접 골라야 한다.
    var remote: Remote? {
        if let uid = UserDefaults.standard.string(forKey: "remote") { return remoteChoices.first { $0.uid == uid } }
        return remoteChoices.first { if case .bluetooth = $0 { true } else { false } }
    }

    func select(wired uid: String) { choose(uid, "wired") }
    func select(remote uid: String) { choose(uid, "remote") }
    private func choose(_ uid: String, _ key: String) {
        UserDefaults.standard.set(uid, forKey: key)
        failedSignature = nil
        restart()
    }

    /// 맥의 출력이 다른 장치로 바뀌면 그쪽 소리는 가로채지 않는다.
    var outputIsElsewhere: Bool { engine != nil && defaultOutput != engine?.wired.id }

    func useWiredOutput() {
        guard let engine else { return }
        do { try HAL.setDefaultOutput(engine.wired.id) } catch { problem = error.localizedDescription }
    }

    // MARK: 켜고 끄기

    func setEnabled(_ on: Bool) {
        enabled = on
        failedSignature = nil
        UserDefaults.standard.set(on, forKey: "enabled")
        problem = nil
        refresh()
    }

    private func observe(_ selector: AudioObjectPropertySelector) {
        var address = AudioObjectPropertyAddress(
            mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        AudioObjectAddPropertyListenerBlock(HAL.system, &address, .main) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.refreshSoon() }
        }
    }

    /// 장치가 바뀔 때 알림이 여러 번 연달아 오므로 잠잠해진 뒤에 처리한다.
    private func refreshSoon() {
        pendingRefresh?.cancel()
        pendingRefresh = Task {
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { refresh() }
        }
    }

    private func restart() {
        failedSignature = nil
        stopEngine()
        refreshSoon()
    }

    private func stopEngine() {
        guard let old = engine else { return }
        engine = nil
        phase = .off
        work.async { old.stop() }
    }

    private func refresh() {
        devices = AudioDevice.all()
        defaultOutput = HAL.defaultOutput
        guard enabled else {
            stopEngine()
            phase = .off
            return
        }
        guard let wired, let remote else {
            stopEngine()
            phase = .waiting(self.wired == nil ? "앰프(유선) 출력을 기다리는 중" : "마샬 스피커를 기다리는 중 (블루투스 연결, 또는 에어플레이·이어폰 구멍 선택)")
            return
        }
        let signature = "\(wired.id)|\(remote.signature)"
        if engine != nil {
            if engineSignature == signature {
                // 켜 둔 채로 선을 꽂아 맥 출력이 이어폰 구멍으로 넘어가면, 음악이 맞춰지지 않은 채 그쪽으로만 나간다.
                if let line = remote.lineDevice, defaultOutput == line.id { try? HAL.setDefaultOutput(wired.id) }
                return
            }
            stopEngine()
        }
        // 실패한 조합은 장치 목록이 바뀔 때마다 되풀이하지 않고, 다시 켜거나 다시 고를 때 시도한다.
        guard phase != .starting, failedSignature != signature else { return }
        start(wired, remote, signature)
    }

    private var failedSignature: String?

    private func start(_ wired: AudioDevice, _ remote: Remote, _ signature: String) {
        phase = .starting
        problem = nil
        let volume = Float(airplayVolume)
        work.async {
            let result = Result<any SyncOutput, Error> {
                switch remote {
                case .bluetooth(let device), .line(let device):
                    return try SyncEngine.startSettled(wired: wired, bluetooth: device)
                case .airplay(let device): return try AirPlayEngine(wired: wired, device: device, volume: volume)
                }
            }
            DispatchQueue.main.async { self.started(result, signature) }
        }
    }

    private func started(_ result: Result<any SyncOutput, Error>, _ signature: String) {
        phase = .off
        switch result {
        case .failure(let error):
            problem = error.localizedDescription
            failedSignature = signature
        case .success(let new):
            guard enabled, let wired, let remote, "\(wired.id)|\(remote.signature)" == signature else {
                work.async { new.stop() }
                refresh()
                return
            }
            engine = new
            engineSignature = signature
            phase = .running
            // 블루투스 스피커가 연결되면 macOS가 출력을 그쪽으로 바꾸곤 한다.
            try? HAL.setDefaultOutput(new.wired.id)
            if let total = UserDefaults.standard.object(forKey: storageKey(new)) as? Double {
                new.delayMs = total - new.remoteReportedLatencyMs
                isCalibrated = true
            } else {
                isCalibrated = false
            }
            delayMs = new.delayMs
            lastMeasured = UserDefaults.standard.object(forKey: measuredKey(new)) as? Date
            if !isCalibrated || calibrateOnConnect { calibrate() }
        }
    }

    // MARK: 딜레이

    private func storageKey(_ engine: any SyncOutput) -> String { "latency|\(engine.wired.uid)|\(engine.remoteUID)" }
    private func measuredKey(_ engine: any SyncOutput) -> String { "measured|\(engine.wired.uid)|\(engine.remoteUID)" }

    /// macOS가 보정하는 양(보고된 지연)은 연결마다 달라질 수 있어, 그것까지 더한 전체 지연을 저장한다.
    private func save(_ engine: any SyncOutput) {
        delayMs = engine.delayMs
        UserDefaults.standard.set(engine.delayMs + engine.remoteReportedLatencyMs, forKey: storageKey(engine))
    }

    func adjust(by ms: Double) {
        guard let engine, phase == .running else { return }
        let limit = SyncEngine.maximumDelayMs
        engine.delayMs = min(max((engine.delayMs + ms).rounded(), engine.canDelayRemote ? -limit : 0), limit)
        isCalibrated = true
        save(engine)
    }

    func calibrate() {
        guard let engine, phase == .running else { return }
        phase = .calibrating
        problem = nil
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        report = "SpeakerSync \(version) · \(Date().formatted(date: .numeric, time: .standard))\n"
            + "앰프: \(engine.wired.name) · 마샬: \(engine.remoteName)\n시작: \(engine.details)\n"
        let note: @Sendable (String) -> Void = { line in
            DispatchQueue.main.async { MainActor.assumeIsolated { self.report += line + "\n" } }
        }
        AVCaptureDevice.requestAccess(for: .audio) { allowed in
            self.work.async {
                let result = Result {
                    guard allowed else { throw CalibrationError.silentMicrophone }
                    defer { note("끝: " + engine.details) }
                    return try Calibrator.calibrate(engine, note: note)
                }
                DispatchQueue.main.async { self.calibrated(engine, result) }
            }
        }
    }

    private func calibrated(_ measured: any SyncOutput, _ result: Result<SyncCore.Measurement, Error>) {
        guard measured === engine else { return }  // 측정하는 동안 연결이 끊겼다
        phase = .running
        switch result {
        case .success(let measurement):
            problem = measurement.caution
            isCalibrated = true
            save(measured)
            lastMeasured = Date()
            UserDefaults.standard.set(lastMeasured, forKey: measuredKey(measured))
        case .failure(let error):
            problem = error.localizedDescription
            report += "실패: \(error.localizedDescription)\n"
        }
    }

    func copyReport() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(report, forType: .string)
    }

    var usesAirPlay: Bool { engine is AirPlayEngine }

    /// 음량 막대를 놓았을 때 스피커에 알린다.
    func applyAirPlayVolume() {
        guard let engine = engine as? AirPlayEngine else { return }
        let volume = Float(airplayVolume)
        work.async { engine.setVolume(volume) }
    }

    /// 메뉴가 열려 있는 동안 1초마다 부른다.
    func pollLevel() { hearsAudio = (engine?.takeInputPeak() ?? 0) > 0.0001 }
}
