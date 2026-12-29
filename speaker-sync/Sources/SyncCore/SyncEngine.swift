import CoreAudio
import Foundation
import Synchronization

/// 유선 출력으로 가는 시스템 소리를 가로채(Core Audio Tap) 유선과 블루투스 양쪽으로 다시 내보낸다.
/// `bluetooth` 자리에는 맥북 이어폰 구멍처럼 선으로 이은 두 번째 출력도 올 수 있다.
///
/// 멈추거나 앱이 종료되면 Tap도 사라져서 소리는 원래대로 유선 출력에서 바로 난다.
/// 오디오 스레드와는 Atomic으로만 값을 주고받고, 시작·정지·측정은 한 번에 한 스레드에서만 부른다.
public final class SyncEngine: SyncOutput, @unchecked Sendable {
    public var remoteName: String { bluetooth.name }
    public var remoteUID: String { bluetooth.uid }
    public var remoteReportedLatencyMs: Double { bluetooth.reportedLatencyMs }
    public var canDelayRemote: Bool { true }
    public var failure: String? { nil }
    public var readyAt: Date { .distantPast }
    public var toleranceMs: Double { Calibrator.maximumSpreadMs }
    public var remoteFollowsOurClock: Bool { false }
    public var details: String {
        String(
            format: "%@ · %.0fHz · 스피커가 알린 지연 %.0fms", bluetooth.isBluetooth ? "블루투스" : "선(이어폰 구멍)", sampleRate,
            bluetooth.reportedLatencyMs)
    }

    enum Speaker: Int { case wired, bluetooth }
    /// 한쪽을 늦출 수 있는 한도. 에어플레이로 보낸 멀티룸 묶음은 실제로 2.9초쯤 늦었다.
    static let maximumDelaySeconds = 5.0
    public static let maximumDelayMs = maximumDelaySeconds * 1000
    /// 테스트 버퍼 길이. 가장 긴 측정이 들어가야 한다.
    static let maximumTestSeconds = Schedule(pairs: Calibrator.maximumPairs).duration + 1

    public let wired: AudioDevice
    public let bluetooth: AudioDevice
    /// 두 스피커가 함께 쓰는 샘플레이트. 블루투스가 연결될 때 정해진 값을 따른다. 선으로 이은 출력은 앰프 쪽 값을 따른다.
    public let sampleRate: Double

    private let originalWiredRate: Double
    private let originalRemoteRate: Double
    private let wiredChannels: Int
    private var tap = AudioObjectID(0)
    private var aggregate = AudioObjectID(0)
    private var proc: AudioDeviceIOProcID?

    // 오디오 스레드 전용
    private let lines: [DelayLine]
    private let testTracks: [UnsafeMutablePointer<Float>]
    private let testCapacity: Int
    private var testPosition = 0

    // 스레드 사이 공유
    private let wiredDelay = Atomic<Int>(0)
    private let bluetoothDelay = Atomic<Int>(0)
    private let testLength = Atomic<Int>(0)  // 0이면 테스트 중이 아님
    private let testHostTime = Atomic<UInt64>(0)
    private let muteMask = Atomic<Int>(0)
    private let inputPeak = Atomic<UInt32>(0)

    public init(wired: AudioDevice, bluetooth: AudioDevice) throws {
        self.wired = wired
        self.bluetooth = bluetooth
        // 블루투스 전송 속도는 연결할 때 정해진다. 집합 장치가 이를 다른 값으로 바꾸면 스피커가 느리게
        // 재생하면서 지연이 계속 늘어나므로, 유선 쪽을 블루투스에 맞춘다.
        // 선으로 이은 출력은 그런 제약이 없으므로 앰프(CD50n) 쪽은 그대로 두고 이어폰 구멍 쪽을 맞춘다.
        sampleRate = bluetooth.isBluetooth ? bluetooth.sampleRate : wired.sampleRate
        originalWiredRate = wired.sampleRate
        originalRemoteRate = bluetooth.sampleRate
        wiredChannels = wired.outputChannels
        let maximum = Int(Self.maximumDelaySeconds * sampleRate)
        lines = [DelayLine(minimumCapacity: maximum), DelayLine(minimumCapacity: maximum)]
        testCapacity = Int(Self.maximumTestSeconds * sampleRate)
        let capacity = testCapacity
        testTracks = (0..<2).map { _ in
            let track = UnsafeMutablePointer<Float>.allocate(capacity: capacity)
            track.initialize(repeating: 0, count: capacity)
            return track
        }
        do { try start() } catch {
            stop()
            throw error
        }
    }

    /// 스피커가 보고하는 지연은 새로 연결한 뒤 처음 재생할 때 바뀐다. macOS가 바뀐 값으로 보정하도록 그때는 다시 만든다.
    public static func startSettled(wired: AudioDevice, bluetooth: AudioDevice) throws -> SyncEngine {
        let before = bluetooth.reportedLatencyMs
        let engine = try SyncEngine(wired: wired, bluetooth: bluetooth)
        guard bluetooth.isBluetooth else { return engine }
        Thread.sleep(forTimeInterval: 2)
        guard abs(bluetooth.reportedLatencyMs - before) > 1 else { return engine }
        engine.stop()
        return try SyncEngine(wired: wired, bluetooth: bluetooth)
    }

    deinit {
        stop()
        testTracks.forEach { $0.deallocate() }
    }

    /// 유선을 늦추는 시간(ms). 음수면 블루투스를 늦춘다.
    public var delayMs: Double {
        get { Double(wiredDelay.load(ordering: .relaxed) - bluetoothDelay.load(ordering: .relaxed)) / sampleRate * 1000 }
        set {
            let limit = Self.maximumDelayMs
            let frames = Int((min(max(newValue, -limit), limit) / 1000 * sampleRate).rounded())
            wiredDelay.store(max(0, frames), ordering: .relaxed)
            bluetoothDelay.store(max(0, -frames), ordering: .relaxed)
        }
    }

    /// 마지막으로 읽은 뒤 시스템 소리의 최대 크기. 0이면 소리가 없거나 녹음 권한이 없는 것이다.
    public func takeInputPeak() -> Float { Float(bitPattern: inputPeak.exchange(0, ordering: .relaxed)) }

    /// 진단용: 한쪽 스피커만 끈다.
    func setMuted(_ speaker: Speaker?) { muteMask.store(speaker.map { 1 << $0.rawValue } ?? 0, ordering: .relaxed) }

    private func start() throws {
        try wired.setSampleRate(sampleRate)
        if !bluetooth.isBluetooth { try bluetooth.setSampleRate(sampleRate) }

        var pid = getpid()
        var address = HAL.address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var me = AudioObjectID(0)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        try check(
            AudioObjectGetPropertyData(HAL.system, &address, UInt32(MemoryLayout<pid_t>.size), &pid, &size, &me), "앱 확인")

        let description = CATapDescription(
            __excludingProcesses: me == 0 ? [] : [NSNumber(value: me)], andDeviceUID: wired.uid, withStream: 0)
        description.name = "SpeakerSync"
        description.isPrivate = true
        description.muteBehavior = .mutedWhenTapped
        try check(AudioHardwareCreateProcessTap(description, &tap), "시스템 소리 연결")

        let composition: [String: Any] = [
            kAudioAggregateDeviceNameKey: "SpeakerSync",
            kAudioAggregateDeviceUIDKey: "SpeakerSync.\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: 1,
            kAudioAggregateDeviceIsStackedKey: 0,
            kAudioAggregateDeviceMainSubDeviceKey: wired.uid,
            kAudioAggregateDeviceSubDeviceListKey: [
                [kAudioSubDeviceUIDKey: wired.uid, kAudioSubDeviceDriftCompensationKey: 0],
                [kAudioSubDeviceUIDKey: bluetooth.uid, kAudioSubDeviceDriftCompensationKey: 1],
            ],
            kAudioAggregateDeviceTapListKey: [
                [kAudioSubTapUIDKey: description.uuid.uuidString, kAudioSubTapDriftCompensationKey: 1]
            ],
        ]
        try check(AudioHardwareCreateAggregateDevice(composition as CFDictionary, &aggregate), "두 스피커 묶기")
        for _ in 0..<60 where HAL.objects(aggregate, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).count < 2 {
            Thread.sleep(forTimeInterval: 0.05)
        }
        guard HAL.objects(aggregate, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).count >= 2 else {
            throw HALError(operation: "두 스피커 묶기", status: kAudioHardwareNotReadyError)
        }
        try check(
            AudioDeviceCreateIOProcIDWithBlock(&proc, aggregate, nil) { [unowned self] _, input, _, output, time in
                render(input, output, time.pointee.mHostTime)
            }, "재생 준비")
        try check(AudioDeviceStart(aggregate, proc), "재생 시작")
    }

    public func stop() {
        if let proc {
            AudioDeviceStop(aggregate, proc)
            AudioDeviceDestroyIOProcID(aggregate, proc)
        }
        proc = nil
        if aggregate != 0 { AudioHardwareDestroyAggregateDevice(aggregate) }
        aggregate = 0
        if tap != 0 { AudioHardwareDestroyProcessTap(tap) }
        tap = 0
        try? wired.setSampleRate(originalWiredRate)
        if !bluetooth.isBluetooth { try? bluetooth.setSampleRate(originalRemoteRate) }
    }

    private func render(
        _ input: UnsafePointer<AudioBufferList>, _ output: UnsafeMutablePointer<AudioBufferList>, _ hostTime: UInt64
    ) {
        // 장치 자체 입력(마이크 등)이 있으면 앞에 오고 Tap은 항상 마지막이다.
        let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input)).last
        let sourceData = source?.mData.map { UnsafePointer($0.assumingMemoryBound(to: Float.self)) }
        let sourceChannels = max(1, Int(source?.mNumberChannels ?? 1))
        let sourceFrames = Int(source?.mDataByteSize ?? 0) / (4 * sourceChannels)

        if let sourceData {
            var peak = Float(bitPattern: inputPeak.load(ordering: .relaxed))
            for i in 0..<(sourceFrames * sourceChannels) { peak = max(peak, abs(sourceData[i])) }
            inputPeak.store(peak.bitPattern, ordering: .relaxed)
        }

        let testing = testLength.load(ordering: .acquiring)
        if testing > 0 && testPosition == 0 { testHostTime.store(hostTime, ordering: .relaxed) }
        let muted = muteMask.load(ordering: .relaxed)
        var channelBase = 0, frames = 0, done = 0
        for buffer in UnsafeMutableAudioBufferListPointer(output) {
            let channels = Int(buffer.mNumberChannels)
            guard channels > 0, let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
            frames = Int(buffer.mDataByteSize) / (4 * channels)
            let speaker = channelBase < wiredChannels ? 0 : 1
            channelBase += channels
            // 스피커마다 첫 스테레오 스트림만 쓴다.
            guard done & (1 << speaker) == 0 else {
                memset(data, 0, Int(buffer.mDataByteSize))
                continue
            }
            done |= 1 << speaker
            let delay = speaker == 0 ? wiredDelay.load(ordering: .relaxed) : bluetoothDelay.load(ordering: .relaxed)
            let gain: Float = muted & (1 << speaker) == 0 ? 1 : 0
            if testing > 0 {
                let ready = testPosition + frames <= testing
                lines[speaker].process(
                    input: ready ? UnsafePointer(testTracks[speaker] + testPosition) : nil, inputChannels: 1,
                    output: data, outputChannels: channels, frames: frames, targetDelay: delay)
            } else {
                lines[speaker].process(
                    input: sourceFrames >= frames ? sourceData : nil, inputChannels: sourceChannels,
                    output: data, outputChannels: channels, frames: frames, targetDelay: delay, gain: gain)
            }
        }
        if testing > 0 {
            testPosition += frames
            if testPosition >= testing {
                testPosition = 0
                testLength.store(0, ordering: .releasing)
            }
        }
    }

    /// 음악 대신 스피커별 테스트 트랙을 한 번 재생하고, 첫 샘플이 나간 시각(host time)을 돌려준다.
    public func playTest(_ tracks: [[Float]]) throws -> UInt64 {
        let length = tracks[0].count
        precondition(tracks.count == 2 && tracks[1].count == length && length <= testCapacity)
        for (destination, track) in zip(testTracks, tracks) {
            track.withUnsafeBufferPointer { destination.update(from: $0.baseAddress!, count: length) }
        }
        testHostTime.store(0, ordering: .relaxed)
        testLength.store(length, ordering: .releasing)
        let deadline = Date().addingTimeInterval(Double(length) / sampleRate + 5)
        while testLength.load(ordering: .acquiring) > 0 {
            guard Date() < deadline else {
                testLength.store(0, ordering: .releasing)
                throw CalibrationError.noPlayback
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return testHostTime.load(ordering: .relaxed)
    }
}
