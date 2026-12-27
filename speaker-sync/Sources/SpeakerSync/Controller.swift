import AVFoundation
import AppKit
import CoreAudio
import Observation
import SyncCore

/// 장치 연결 상태를 지켜보면서 엔진을 켜고 끄고, 측정 결과를 저장한다.
@MainActor @Observable
final class Controller {
    enum Phase: Equatable { case off, waiting(String), starting, running, calibrating }

    private(set) var phase = Phase.off
    private(set) var problem: String?
    private(set) var devices: [AudioDevice] = []
    private(set) var delayMs = 0.0
    private(set) var isCalibrated = false
    /// 지금 쓰는 스피커 조합을 마지막으로 측정한 때.
    private(set) var lastMeasured: Date?
    private(set) var defaultOutput = HAL.defaultOutput
    private(set) var hearsAudio = false

    private(set) var enabled = UserDefaults.standard.bool(forKey: "enabled")
    var calibrateOnConnect = UserDefaults.standard.bool(forKey: "calibrateOnConnect") {
        didSet { UserDefaults.standard.set(calibrateOnConnect, forKey: "calibrateOnConnect") }
    }

    private var engine: SyncEngine?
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
        refresh()
    }

    // MARK: 장치 선택

    var wiredChoices: [AudioDevice] { devices.filter { $0.hasOutput && !$0.isBluetooth && !$0.isAggregate } }
    var bluetoothChoices: [AudioDevice] { devices.filter { $0.hasOutput && $0.isBluetooth } }

    var wired: AudioDevice? {
        if let uid = UserDefaults.standard.string(forKey: "wired") { return wiredChoices.first { $0.uid == uid } }
        return wiredChoices.first { $0.id == defaultOutput } ?? wiredChoices.first { $0.uid == "BuiltInHeadphoneOutputDevice" }
    }
    var bluetooth: AudioDevice? {
        if let uid = UserDefaults.standard.string(forKey: "bluetooth") { return bluetoothChoices.first { $0.uid == uid } }
        return bluetoothChoices.first
    }

    func select(wired uid: String) { choose(uid, "wired") }
    func select(bluetooth uid: String) { choose(uid, "bluetooth") }
    private func choose(_ uid: String, _ key: String) {
        UserDefaults.standard.set(uid, forKey: key)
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
        guard let wired, let bluetooth else {
            stopEngine()
            phase = .waiting(self.wired == nil ? "앰프(유선) 출력을 기다리는 중" : "마샬(블루투스) 연결을 기다리는 중")
            return
        }
        if let engine {
            // 다시 연결된 장치는 번호가 바뀐다. 샘플레이트가 달라져도 새로 시작해야 한다.
            if engine.wired.id == wired.id, engine.bluetooth.id == bluetooth.id, bluetooth.sampleRate == engine.sampleRate { return }
            stopEngine()
        }
        guard phase != .starting else { return }
        start(wired, bluetooth)
    }

    private func start(_ wired: AudioDevice, _ bluetooth: AudioDevice) {
        phase = .starting
        problem = nil
        work.async {
            let result = Result { try SyncEngine.startSettled(wired: wired, bluetooth: bluetooth) }
            DispatchQueue.main.async { self.started(result) }
        }
    }

    private func started(_ result: Result<SyncEngine, Error>) {
        phase = .off
        switch result {
        case .failure(let error):
            problem = error.localizedDescription
        case .success(let new):
            guard enabled, wired?.id == new.wired.id, bluetooth?.id == new.bluetooth.id else {
                work.async { new.stop() }
                refresh()
                return
            }
            engine = new
            phase = .running
            // 블루투스 스피커가 연결되면 macOS가 출력을 그쪽으로 바꾸곤 한다.
            try? HAL.setDefaultOutput(new.wired.id)
            if let total = UserDefaults.standard.object(forKey: storageKey(new)) as? Double {
                new.delayMs = total - new.bluetooth.reportedLatencyMs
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

    private func storageKey(_ engine: SyncEngine) -> String { "latency|\(engine.wired.uid)|\(engine.bluetooth.uid)" }
    private func measuredKey(_ engine: SyncEngine) -> String { "measured|\(engine.wired.uid)|\(engine.bluetooth.uid)" }

    /// macOS가 보정하는 양(보고된 지연)은 연결마다 달라질 수 있어, 그것까지 더한 전체 지연을 저장한다.
    private func save(_ engine: SyncEngine) {
        delayMs = engine.delayMs
        UserDefaults.standard.set(engine.delayMs + engine.bluetooth.reportedLatencyMs, forKey: storageKey(engine))
    }

    func adjust(by ms: Double) {
        guard let engine, phase == .running else { return }
        let limit = SyncEngine.maximumDelayMs
        engine.delayMs = min(max((engine.delayMs + ms).rounded(), -limit), limit)
        isCalibrated = true
        save(engine)
    }

    func calibrate() {
        guard let engine, phase == .running else { return }
        phase = .calibrating
        problem = nil
        AVCaptureDevice.requestAccess(for: .audio) { allowed in
            self.work.async {
                let result = Result {
                    guard allowed else { throw CalibrationError.silentMicrophone }
                    return try Calibrator.calibrate(engine)
                }
                DispatchQueue.main.async { self.calibrated(engine, result) }
            }
        }
    }

    private func calibrated(_ measured: SyncEngine, _ result: Result<SyncCore.Measurement, Error>) {
        guard measured === engine else { return }  // 측정하는 동안 연결이 끊겼다
        phase = .running
        switch result {
        case .success:
            isCalibrated = true
            save(measured)
            lastMeasured = Date()
            UserDefaults.standard.set(lastMeasured, forKey: measuredKey(measured))
        case .failure(let error):
            problem = error.localizedDescription
        }
    }

    /// 메뉴가 열려 있는 동안 1초마다 부른다.
    func pollLevel() { hearsAudio = (engine?.takeInputPeak() ?? 0) > 0.0001 }
}
