import CoreAudio
import Foundation

public enum CalibrationError: LocalizedError, Equatable {
    case noMicrophone
    case noPlayback
    case silentMicrophone
    case notHeard(String)
    case speedMismatch(String)
    case unstable
    case outOfRange(Double)
    case remoteIsEarlier(String)
    case drifting(String)

    /// 테스트음을 키우면 나아질 수 있는 실패인지.
    var mayImproveWhenLouder: Bool {
        switch self {
        case .notHeard, .unstable, .speedMismatch, .drifting: true
        default: false
        }
    }

    public var errorDescription: String? {
        switch self {
        case .noMicrophone: "내장 마이크를 찾을 수 없습니다. 맥북 덮개가 닫혀 있으면 열어 주세요."
        case .noPlayback: "스피커로 소리가 나가지 않았습니다. 껐다 켜 주세요."
        case .silentMicrophone: "마이크 입력이 없습니다. 시스템 설정에서 마이크 권한을 확인하세요."
        case .notHeard(let name):
            "\(name)의 테스트음이 들리지 않습니다. 볼륨을 올리거나 주변을 조용히 해 주세요. "
                + "소리가 \(String(format: "%.0f", Schedule.window.upperBound))초보다 늦게 나오는 경우에도 잴 수 없습니다."
        case .speedMismatch(let name): "\(name)의 소리가 잴 때마다 더 늦어집니다(재생 속도가 맞지 않음). 블루투스 스피커라면 연결을 끊었다가 다시 연결해 주세요."
        case .unstable: "측정값이 일정하지 않습니다. 주변을 조용히 하고 다시 시도해 주세요."
        case .drifting(let name):
            "\(name)의 소리 나는 시각이 잴 때마다 달라집니다. 스피커가 자리를 잡도록 잠시 뒤에 다시 측정해 주세요."
        case .remoteIsEarlier(let name): "\(name) 소리가 앰프보다 먼저 납니다. 이 방식에서는 앰프 쪽만 늦출 수 있습니다."
        case .outOfRange(let ms):
            "시간 차이가 \(String(format: "%.0f", abs(ms)))ms로, 맞출 수 있는 한도(\(String(format: "%.0f", SyncEngine.maximumDelayMs))ms)를 넘습니다."
        }
    }
}

/// 마이크 녹음. 메모리에만 두고 파일로 남기지 않는다.
final class Recorder {
    private let device: AudioObjectID
    private let buffer: UnsafeMutableBufferPointer<Float>
    private var proc: AudioDeviceIOProcID?
    private var firstSampleTime = -1.0
    private(set) var firstHostTime: UInt64 = 0
    private var end = 0

    init(device: AudioObjectID, capacity: Int) {
        self.device = device
        buffer = .allocate(capacity: capacity)
        buffer.initialize(repeating: 0)
    }

    func start() throws {
        try check(
            AudioDeviceCreateIOProcIDWithBlock(&proc, device, nil) { [unowned self] _, input, inputTime, _, _ in
                let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
                guard let first = list.first, let data = first.mData?.assumingMemoryBound(to: Float.self) else { return }
                if firstSampleTime < 0 {
                    firstSampleTime = inputTime.pointee.mSampleTime
                    firstHostTime = inputTime.pointee.mHostTime
                }
                let channels = max(1, Int(first.mNumberChannels))
                let frames = Int(first.mDataByteSize) / (4 * channels)
                let offset = Int(inputTime.pointee.mSampleTime - firstSampleTime)
                guard offset >= 0, offset + frames <= buffer.count else { return }
                for frame in 0..<frames { buffer[offset + frame] = data[frame * channels] }
                end = max(end, offset + frames)
            }, "마이크 준비")
        try check(AudioDeviceStart(device, proc), "마이크 시작")
    }

    func stop() -> [Float] {
        if let proc {
            AudioDeviceStop(device, proc)
            AudioDeviceDestroyIOProcID(device, proc)
            self.proc = nil
        }
        return Array(buffer.prefix(end))
    }

    deinit {
        _ = stop()
        buffer.deallocate()
    }
}

/// 두 스피커가 번갈아 테스트음을 내는 순서.
struct Schedule {
    static let lead = 0.4
    /// 테스트음을 내보낸 뒤 도착을 기다리는 구간(초). 멀티룸으로 묶은 스피커는 2초 넘게 늦을 수 있고,
    /// 확인 측정 때는 유선도 딜레이만큼 늦게 나오므로 최대 딜레이에 유선 자체 지연 여유(0.3초)를 더한다.
    static let window = -0.02...(SyncEngine.maximumDelaySeconds + 0.3)
    /// 테스트음 간격(초). 앞뒤 테스트음(다른 스피커)이 `window` 안에 들어오지 않을 만큼 띄운다:
    /// 가장 늦게 도착한 앞 테스트음이 끝난 뒤에 다음 구간이 시작되어야 한다.
    static let slot = window.upperBound + Chirp.up.duration + 0.18
    static let chirps = [Chirp.up, Chirp.down]
    let pairs: Int

    var duration: Double { Self.lead + Double(pairs * 2) * Self.slot }
    func emission(speaker: Int, pair: Int) -> Double { Self.lead + Double(pair * 2 + speaker) * Self.slot }

    func tracks(rate: Double, levels: [Float]) -> [[Float]] {
        (0..<2).map { speaker in
            var track = [Float](repeating: 0, count: Int(duration * rate))
            let wave = Self.chirps[speaker].samples(rate: rate)
            for pair in 0..<pairs {
                let at = Int(emission(speaker: speaker, pair: pair) * rate)
                for (i, value) in wave.enumerated() { track[at + i] = value * levels[speaker] }
            }
            return track
        }
    }
}

public struct Measurement {
    /// 블루투스가 유선보다 늦게 도착한 시간(ms). 음수면 유선이 더 늦다.
    public let offsetMs: Double
    /// 반복 측정값 중 가운데 값에서 가장 멀리 떨어진 정도(ms).
    public let spreadMs: Double
    public let wiredSNR: Double
    public let bluetoothSNR: Double
    /// 서로 맞아떨어져 결과에 쓴 측정 횟수와 전체 횟수.
    public var used = 0
    public var total = 0
    /// 맞추기는 했지만 사용자가 알아야 할 점(확인 측정이 흔들림 등).
    public var caution: String?
}

/// 한 번의 녹음에서 찾은 것 전부. 실패했을 때 원인을 볼 수 있게 남긴다.
struct Analysis {
    /// [스피커][순서] 테스트음을 내보낸 뒤 도착하기까지의 시간(초)과 세기. 아무것도 못 찾았으면 nil.
    var arrivals: [[Arrival?]]
    var result: Result<Measurement, CalibrationError>

    /// 사람이 읽고 복사할 수 있는 한 줄 요약. 괄호 안은 신호 세기, 물음표는 너무 약해서 버린 값.
    func summary(names: [String]) -> String {
        func list(_ speaker: Int) -> String {
            arrivals[speaker].map { hit in
                guard let hit else { return "없음" }
                return String(format: "%@%.1f(%.0f)", hit.snr >= Calibrator.minimumSNR ? "" : "?", hit.time * 1000, hit.snr)
            }.joined(separator: " ")
        }
        let gaps = zip(arrivals[0], arrivals[1]).map { wired, remote -> String in
            guard let wired, let remote, wired.snr >= Calibrator.minimumSNR, remote.snr >= Calibrator.minimumSNR else { return "-" }
            return String(format: "%.1f", (remote.time - wired.time) * 1000)
        }.joined(separator: " ")
        let outcome: String
        switch result {
        case .success(let m): outcome = String(format: "차이 %.1fms (%d/%d회 일치, 흩어짐 %.1fms)", m.offsetMs, m.used, m.total, m.spreadMs)
        case .failure(let error): outcome = "실패: \(error.localizedDescription)"
        }
        return "\(names[0]) 지연ms(세기): \(list(0))\n\(names[1]) 지연ms(세기): \(list(1))\n차이ms: \(gaps)\n→ \(outcome)"
    }
}

/// 앰프(유선)와 떨어진 스피커(블루투스 또는 에어플레이)로 함께 소리를 내보내는 엔진이 갖춰야 할 것.
public protocol SyncOutput: AnyObject, Sendable {
    var wired: AudioDevice { get }
    var remoteName: String { get }
    var remoteUID: String { get }
    var sampleRate: Double { get }
    /// 유선을 늦추는 시간(ms). 음수면 떨어진 스피커를 늦춘다(할 수 있을 때만).
    var delayMs: Double { get set }
    var canDelayRemote: Bool { get }
    /// macOS가 이미 보정하는 지연(ms). 에어플레이는 0.
    var remoteReportedLatencyMs: Double { get }
    /// 연결이 끊겨 다시 시작해야 하면 그 이유.
    var failure: String? { get }
    /// 이 시각 전에는 스피커가 아직 시간을 맞추는 중이라 재지 않는다.
    var readyAt: Date { get }
    /// 측정값이 이만큼(ms)까지 흩어져도 같은 값으로 본다.
    var toleranceMs: Double { get }
    /// 떨어진 스피커가 우리가 알려 준 시각에 맞춰 재생하는지(에어플레이). 블루투스와 선으로 이은 출력은 아니다.
    var remoteFollowsOurClock: Bool { get }
    /// 측정 기록에 남길 연결 정보.
    var details: String { get }
    func stop()
    func takeInputPeak() -> Float
    /// 음악 대신 스피커별 테스트 트랙([유선, 떨어진 스피커])을 한 번 재생하고, 첫 샘플이 나간 시각(host time)을 돌려준다.
    func playTest(_ tracks: [[Float]]) throws -> UInt64
}

public enum Calibrator {
    static let minimumSNR = 8.0
    static let maximumSpreadMs = 3.0
    /// 한 번 측정에 쓰는 테스트음 쌍의 최대 개수.
    /// 테스트음 한 쌍에 11초쯤 걸리므로 횟수를 늘리기 어렵다. 3회 중 2회가 일치하면 쓴다.
    static let maximumPairs = 3
    static let verifyPairs = 2

    /// 녹음에서 두 스피커의 시간 차이를 계산한다. `start`는 녹음 시작부터 테스트 재생 시작까지의 시간(초).
    static func analyze(
        _ recording: [Float], rate: Double, start: Double, schedule: Schedule, names: [String],
        toleranceMs: Double = maximumSpreadMs
    ) throws -> Measurement {
        try inspect(recording, rate: rate, start: start, schedule: schedule, names: names, toleranceMs: toleranceMs).result.get()
    }

    /// `analyze`와 같지만 실패해도 찾은 값들을 함께 돌려준다.
    ///
    /// 한두 번 튄 값(소음을 테스트음으로 잘못 잡은 것 등) 때문에 전체가 실패하지 않도록,
    /// 서로 `toleranceMs` 안에서 맞아떨어지는 측정이 과반이면 그 값들만 쓴다.
    static func inspect(
        _ recording: [Float], rate: Double, start: Double, schedule: Schedule, names: [String],
        toleranceMs: Double = maximumSpreadMs
    ) -> Analysis {
        var arrivals: [[Arrival?]] = [[], []]
        for speaker in 0..<2 {
            for pair in 0..<schedule.pairs {
                let emitted = start + schedule.emission(speaker: speaker, pair: pair)
                let window = (emitted + Schedule.window.lowerBound)...(emitted + Schedule.window.upperBound)
                let hit = Detector.firstArrival(recording, rate: rate, chirp: Schedule.chirps[speaker], window: window)
                arrivals[speaker].append(hit.map { Arrival(time: $0.time - emitted, snr: $0.snr) })
            }
        }
        let heard = arrivals.map { $0.map { hit in hit.flatMap { $0.snr >= minimumSNR ? $0 : nil } } }
        let needed = schedule.pairs / 2 + 1
        let offsets = zip(heard[0], heard[1]).compactMap { wired, remote -> Double? in
            guard let wired, let remote else { return nil }
            return (remote.time - wired.time) * 1000
        }
        // 가장 많은 측정이 모여 있는 값을 찾는다.
        var best: [Double] = []
        for center in offsets {
            let group = offsets.filter { abs($0 - center) <= toleranceMs }
            if group.count > best.count { best = group }
        }
        if best.count >= needed {
            let center = median(best)
            var result = Measurement(
                offsetMs: center, spreadMs: best.map { abs($0 - center) }.max() ?? 0,
                wiredSNR: median(heard[0].compactMap { $0?.snr }), bluetoothSNR: median(heard[1].compactMap { $0?.snr }))
            result.used = best.count
            result.total = schedule.pairs
            return Analysis(arrivals: arrivals, result: .success(result))
        }
        for speaker in 0..<2 where heard[speaker].compactMap({ $0 }).count < needed {
            return Analysis(arrivals: arrivals, result: .failure(.notHeard(names[speaker])))
        }
        // 전송 속도와 재생 속도가 다르면 (예: 48kHz를 44.1kHz로 재생) 지연이 매번 같은 쪽으로 크게 늘어난다.
        for speaker in 0..<2 {
            let steps = zip(heard[speaker].dropFirst(), heard[speaker]).compactMap { later, earlier -> Double? in
                guard let later, let earlier else { return nil }
                return (later.time - earlier.time) * 1000
            }
            let oneWay = steps.allSatisfy { $0 > 0 } || steps.allSatisfy { $0 < 0 }
            if steps.count >= 2, oneWay, median(steps.map(abs)) > 20 {
                return Analysis(arrivals: arrivals, result: .failure(.speedMismatch(names[speaker])))
            }
        }
        return Analysis(arrivals: arrivals, result: .failure(.unstable))
    }

    /// 지금 딜레이가 적용된 상태에서 남아 있는 차이를 잰다. `note`에는 찾은 값들을 사람이 읽을 수 있게 적는다.
    static func measure(
        _ engine: any SyncOutput, pairs: Int, levels: [Float], label: String = "측정", note: (String) -> Void = { _ in }
    ) throws -> Measurement {
        guard let mic = AudioDevice.builtInMicrophone() else { throw CalibrationError.noMicrophone }
        let schedule = Schedule(pairs: pairs)
        let recorder = Recorder(device: mic.id, capacity: Int((schedule.duration + 7) * mic.sampleRate))
        try recorder.start()
        let played = try engine.playTest(schedule.tracks(rate: engine.sampleRate, levels: levels))
        let recording = recorder.stop()
        guard recording.contains(where: { $0 != 0 }) else { throw CalibrationError.silentMicrophone }
        let seconds = { (host: UInt64) in Double(AudioConvertHostTimeToNanos(host)) / 1e9 }
        let names = [engine.wired.name, engine.remoteName]
        let analysis = inspect(
            recording, rate: mic.sampleRate, start: seconds(played) - seconds(recorder.firstHostTime),
            schedule: schedule, names: names, toleranceMs: engine.toleranceMs)
        note(String(format: "[%@ · 테스트음 크기 %.2f/%.2f · 앰프 늦춤 %.0fms]\n", label, levels[0], levels[1], engine.delayMs)
            + analysis.summary(names: names))
        do { return try analysis.result.get() } catch CalibrationError.speedMismatch(let name) where engine.remoteFollowsOurClock {
            throw CalibrationError.drifting(name)
        }
    }

    /// 차이를 재서 딜레이를 적용하고, 다시 재서 확인한다. 확인 측정에서 남은 차이를 돌려준다.
    public static func calibrate(_ engine: any SyncOutput, note: (String) -> Void = { _ in }) throws -> Measurement {
        let wait = engine.readyAt.timeIntervalSinceNow
        if wait > 0 {
            note(String(format: "연결이 자리 잡기를 %.0f초 기다림", wait))
            Thread.sleep(forTimeInterval: wait)
        }
        // 보통 유선이 훨씬 크게 들리므로 작게 시작하고, 안 들리거나 값이 흔들리면 키워서 다시 잰다.
        var levels: [Float] = [0.06, 0.2]
        let first: Measurement
        do { first = try measure(engine, pairs: maximumPairs, levels: levels, label: "1차", note: note) } catch let error as CalibrationError
            where error.mayImproveWhenLouder
        {
            levels = [0.3, 0.6]
            first = try measure(engine, pairs: maximumPairs, levels: levels, label: "2차(크게)", note: note)
        }
        let previous = engine.delayMs
        guard abs(previous + first.offsetMs) <= SyncEngine.maximumDelayMs else {
            throw CalibrationError.outOfRange(previous + first.offsetMs)
        }
        guard engine.canDelayRemote || previous + first.offsetMs >= -engine.toleranceMs else {
            throw CalibrationError.remoteIsEarlier(engine.remoteName)
        }
        engine.delayMs = previous + first.offsetMs
        // 확인 측정. 과반이 일치한 값은 이미 믿을 만하므로, 확인이 흔들려도 맞춘 값은 버리지 않고 알려만 준다.
        do {
            var result = try measure(engine, pairs: verifyPairs, levels: levels, label: "확인", note: note)
            if abs(result.offsetMs) > engine.toleranceMs {
                engine.delayMs += result.offsetMs
                result.caution = String(format: "확인 측정에서 %.0fms가 더 남아 한 번 더 고쳤습니다. 어긋나게 들리면 다시 측정해 주세요.", abs(result.offsetMs))
                note("→ 남은 차이만큼 한 번 더 고침")
            }
            return result
        } catch let error as CalibrationError {
            var result = first
            result.caution = "맞추기는 했지만 확인 측정은 실패했습니다. 어긋나게 들리면 다시 측정해 주세요. (\(error.localizedDescription))"
            return result
        }
    }

    static func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        guard !sorted.isEmpty else { return .nan }
        let mid = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    }
}
