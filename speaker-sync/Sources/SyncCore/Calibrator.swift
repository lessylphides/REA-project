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

    public var errorDescription: String? {
        switch self {
        case .noMicrophone: "내장 마이크를 찾을 수 없습니다. 맥북 덮개가 닫혀 있으면 열어 주세요."
        case .noPlayback: "스피커로 소리가 나가지 않았습니다. 껐다 켜 주세요."
        case .silentMicrophone: "마이크 입력이 없습니다. 시스템 설정에서 마이크 권한을 확인하세요."
        case .notHeard(let name):
            "\(name)의 테스트음이 들리지 않습니다. 볼륨을 올리거나 주변을 조용히 해 주세요. "
                + "소리가 \(String(format: "%.0f", Schedule.window.upperBound))초보다 늦게 나오는 경우에도 잴 수 없습니다."
        case .speedMismatch(let name): "\(name)의 재생 속도가 맞지 않습니다. 블루투스 연결을 끊었다가 다시 연결해 주세요."
        case .unstable: "측정값이 일정하지 않습니다. 주변을 조용히 하고 다시 시도해 주세요."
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
    func stop()
    func takeInputPeak() -> Float
    /// 음악 대신 스피커별 테스트 트랙([유선, 떨어진 스피커])을 한 번 재생하고, 첫 샘플이 나간 시각(host time)을 돌려준다.
    func playTest(_ tracks: [[Float]]) throws -> UInt64
}

public enum Calibrator {
    static let minimumSNR = 8.0
    static let maximumSpreadMs = 3.0
    /// 한 번 측정에 쓰는 테스트음 쌍의 최대 개수.
    static let maximumPairs = 3

    /// 녹음에서 두 스피커의 시간 차이를 계산한다. `start`는 녹음 시작부터 테스트 재생 시작까지의 시간(초).
    static func analyze(
        _ recording: [Float], rate: Double, start: Double, schedule: Schedule, names: [String]
    ) throws -> Measurement {
        var arrivals: [[Arrival]] = [[], []]
        for speaker in 0..<2 {
            for pair in 0..<schedule.pairs {
                let emitted = start + schedule.emission(speaker: speaker, pair: pair)
                let window = (emitted + Schedule.window.lowerBound)...(emitted + Schedule.window.upperBound)
                guard let hit = Detector.firstArrival(recording, rate: rate, chirp: Schedule.chirps[speaker], window: window),
                    hit.snr >= minimumSNR
                else { throw CalibrationError.notHeard(names[speaker]) }
                arrivals[speaker].append(Arrival(time: hit.time - emitted, snr: hit.snr))
            }
        }
        // 전송 속도와 재생 속도가 다르면 (예: 48kHz를 44.1kHz로 재생) 지연이 매번 크게 늘어난다.
        for speaker in 0..<2 {
            let steps = zip(arrivals[speaker].dropFirst(), arrivals[speaker]).map { abs($0.time - $1.time) * 1000 }
            if median(steps) > 20 { throw CalibrationError.speedMismatch(names[speaker]) }
        }
        let offsets = zip(arrivals[0], arrivals[1]).map { ($1.time - $0.time) * 1000 }
        let center = median(offsets)
        let spread = offsets.map { abs($0 - center) }.max() ?? 0
        guard spread <= maximumSpreadMs else { throw CalibrationError.unstable }
        return Measurement(
            offsetMs: center, spreadMs: spread,
            wiredSNR: median(arrivals[0].map(\.snr)), bluetoothSNR: median(arrivals[1].map(\.snr)))
    }

    /// 지금 딜레이가 적용된 상태에서 남아 있는 차이를 잰다.
    static func measure(_ engine: any SyncOutput, pairs: Int, levels: [Float]) throws -> Measurement {
        guard let mic = AudioDevice.builtInMicrophone() else { throw CalibrationError.noMicrophone }
        let schedule = Schedule(pairs: pairs)
        let recorder = Recorder(device: mic.id, capacity: Int((schedule.duration + 7) * mic.sampleRate))
        try recorder.start()
        let played = try engine.playTest(schedule.tracks(rate: engine.sampleRate, levels: levels))
        let recording = recorder.stop()
        guard recording.contains(where: { $0 != 0 }) else { throw CalibrationError.silentMicrophone }
        let seconds = { (host: UInt64) in Double(AudioConvertHostTimeToNanos(host)) / 1e9 }
        return try analyze(
            recording, rate: mic.sampleRate, start: seconds(played) - seconds(recorder.firstHostTime),
            schedule: schedule, names: [engine.wired.name, engine.remoteName])
    }

    /// 차이를 재서 딜레이를 적용하고, 다시 재서 확인한다. 확인 측정에서 남은 차이를 돌려준다.
    public static func calibrate(_ engine: any SyncOutput) throws -> Measurement {
        // 보통 유선이 훨씬 크게 들리므로 작게 시작하고, 안 들리면 키운다.
        var levels: [Float] = [0.06, 0.2]
        let first: Measurement
        do { first = try measure(engine, pairs: maximumPairs, levels: levels) } catch CalibrationError.notHeard {
            levels = [0.3, 0.6]
            first = try measure(engine, pairs: maximumPairs, levels: levels)
        }
        let previous = engine.delayMs
        guard abs(previous + first.offsetMs) <= SyncEngine.maximumDelayMs else {
            throw CalibrationError.outOfRange(previous + first.offsetMs)
        }
        guard engine.canDelayRemote || previous + first.offsetMs >= -maximumSpreadMs else {
            throw CalibrationError.remoteIsEarlier(engine.remoteName)
        }
        engine.delayMs = previous + first.offsetMs
        do {
            let result = try measure(engine, pairs: 2, levels: levels)
            guard abs(result.offsetMs) <= maximumSpreadMs else { throw CalibrationError.unstable }
            return result
        } catch {
            engine.delayMs = previous
            throw error
        }
    }

    static func median(_ values: [Double]) -> Double {
        let sorted = values.sorted()
        guard !sorted.isEmpty else { return .nan }
        let mid = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    }
}
