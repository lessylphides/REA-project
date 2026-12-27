import CoreAudio
import Foundation
import Synchronization

/// 유선 출력으로 가는 시스템 소리를 가로채, 유선으로는 늦춰서 내보내고 에어플레이 스피커로는 네트워크로 보낸다.
///
/// 에어플레이는 보낸 소리를 일부러 1초쯤 뒤에 재생하므로 늘 유선보다 늦다. 그래서 유선만 늦춘다.
/// 켜져 있는 동안에는 음악이 없어도 무음을 계속 보낸다(스피커와의 연결과 시간 기준을 유지하기 위해).
public final class AirPlayEngine: SyncOutput, @unchecked Sendable {
    /// 스피커에 요청하는 재생 지연. 짧을수록 앰프를 덜 늦춰도 되지만 와이파이가 잠깐 막힐 때 끊기기 쉽다.
    static let latencySeconds = 1.0
    static let ringFrames = 1 << 16

    public let wired: AudioDevice
    public let device: AirPlayDevice
    public let sampleRate = RAOP.sampleRate
    public var remoteName: String { device.name }
    public var remoteUID: String { device.uid }
    public var remoteReportedLatencyMs: Double { 0 }
    public var canDelayRemote: Bool { false }
    public private(set) var readyAt = Date.distantPast
    /// 에어플레이 스피커(특히 여러 대 묶음)는 재생 시각이 몇 ms씩 흔들리므로 블루투스보다 넉넉하게 본다.
    public var toleranceMs: Double { 8 }
    public var remoteFollowsOurClock: Bool { true }
    public var details: String {
        let txt = ["am", "md", "et", "cn", "tp", "vs", "fv"].compactMap { key in device.txt[key].map { "\(key)=\($0)" } }
        return "에어플레이 · 요청 지연 \(session?.latencyFrames ?? 0)프레임 · 시계 질문 \(session?.timingRequests ?? 0)회"
            + " · 재전송 요청 \(session?.resendRequests ?? 0)회 · " + txt.joined(separator: " ")
    }
    public var failure: String? { session?.hasFailed == true ? "\(device.name)와의 연결이 끊겼습니다." : nil }

    private let originalWiredRate: Double
    private var tap = AudioObjectID(0)
    private var aggregate = AudioObjectID(0)
    private var proc: AudioDeviceIOProcID?
    private var session: RAOPSession?
    private let timestampBase = UInt32.random(in: .min ... .max)

    // 오디오 스레드 전용
    private let line: DelayLine
    private let testTracks: [UnsafeMutablePointer<Float>]
    private let testCapacity: Int
    private var testPosition = 0

    /// 오디오 스레드가 쓰고 보내는 스레드가 읽는 스테레오 버퍼. 위치는 시작부터 센 프레임 번호다.
    private let ring: UnsafeMutablePointer<Float>
    private let written = Atomic<Int>(0)
    /// "프레임 번호 `anchorFrame`은 시각 `anchorHost`에 유선으로 나간다". 쓰는 도중에는 `anchorGuard`가 홀수다.
    private let anchorGuard = Atomic<Int>(0)
    private let anchorFrame = Atomic<Int>(0)
    private let anchorHost = Atomic<UInt64>(0)

    private let wiredDelay = Atomic<Int>(0)
    private let testLength = Atomic<Int>(0)
    private let testHostTime = Atomic<UInt64>(0)
    private let inputPeak = Atomic<UInt32>(0)
    private let sending = Atomic<Bool>(false)
    private let senderDone = DispatchSemaphore(value: 0)

    public init(wired: AudioDevice, device: AirPlayDevice, volume: Float) throws {
        self.wired = wired
        self.device = device
        originalWiredRate = wired.sampleRate
        line = DelayLine(minimumCapacity: Int(SyncEngine.maximumDelaySeconds * sampleRate))
        testCapacity = Int(SyncEngine.maximumTestSeconds * sampleRate)
        let capacity = testCapacity
        testTracks = (0..<2).map { _ in
            let track = UnsafeMutablePointer<Float>.allocate(capacity: capacity)
            track.initialize(repeating: 0, count: capacity)
            return track
        }
        ring = .allocate(capacity: Self.ringFrames * 2)
        ring.initialize(repeating: 0, count: Self.ringFrames * 2)
        do { try start(volume: volume) } catch {
            stop()
            throw error
        }
    }

    deinit {
        stop()
        testTracks.forEach { $0.deallocate() }
        ring.deallocate()
    }

    /// 유선을 늦추는 시간(ms). 에어플레이 쪽은 늦출 수 없어 0 아래로는 내려가지 않는다.
    public var delayMs: Double {
        get { Double(wiredDelay.load(ordering: .relaxed)) / sampleRate * 1000 }
        set { wiredDelay.store(Int((min(max(newValue, 0), SyncEngine.maximumDelayMs) / 1000 * sampleRate).rounded()), ordering: .relaxed) }
    }

    public func takeInputPeak() -> Float { Float(bitPattern: inputPeak.exchange(0, ordering: .relaxed)) }

    /// 스피커 음량(dB, -30...0).
    public func setVolume(_ decibels: Float) { session?.setVolume(decibels) }

    private func start(volume: Float) throws {
        // 스피커에 먼저 연결해 본다. 안 되면 맥의 소리를 건드리지 않고 끝낸다.
        let session = try RAOPSession(device: device, latencySeconds: Self.latencySeconds)
        self.session = session

        try wired.setSampleRate(sampleRate)
        guard wired.sampleRate == sampleRate else { throw AirPlayError.sampleRate(wired.name) }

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
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: wired.uid, kAudioSubDeviceDriftCompensationKey: 0]],
            kAudioAggregateDeviceTapListKey: [
                [kAudioSubTapUIDKey: description.uuid.uuidString, kAudioSubTapDriftCompensationKey: 1]
            ],
        ]
        try check(AudioHardwareCreateAggregateDevice(composition as CFDictionary, &aggregate), "앰프 출력 준비")
        for _ in 0..<60 where HAL.objects(aggregate, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).isEmpty {
            Thread.sleep(forTimeInterval: 0.05)
        }
        guard !HAL.objects(aggregate, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).isEmpty else {
            throw HALError(operation: "앰프 출력 준비", status: kAudioHardwareNotReadyError)
        }
        try check(
            AudioDeviceCreateIOProcIDWithBlock(&proc, aggregate, nil) { [unowned self] _, input, _, output, time in
                render(input, output, time.pointee.mHostTime)
            }, "재생 준비")
        try check(AudioDeviceStart(aggregate, proc), "재생 시작")

        // 소리가 흐르기 시작한 뒤, 지금 위치부터 보낸다.
        for _ in 0..<60 where written.load(ordering: .acquiring) == 0 { Thread.sleep(forTimeInterval: 0.05) }
        guard written.load(ordering: .acquiring) > 0 else { throw CalibrationError.noPlayback }
        let first = written.load(ordering: .acquiring)
        try session.record(timestamp: timestamp(first), volume: volume)
        // 스피커가 우리 시계에 맞추고 버퍼를 채울 시간을 준다. 그 전에 재면 값이 흔들린다.
        readyAt = Date().addingTimeInterval(8)
        sending.store(true, ordering: .relaxed)
        Thread.detachNewThread { [unowned self] in
            sendLoop(session, from: first)
            senderDone.signal()
        }
    }

    public func stop() {
        if sending.exchange(false, ordering: .relaxed) { senderDone.wait() }
        if let proc {
            AudioDeviceStop(aggregate, proc)
            AudioDeviceDestroyIOProcID(aggregate, proc)
        }
        proc = nil
        if aggregate != 0 { AudioHardwareDestroyAggregateDevice(aggregate) }
        aggregate = 0
        if tap != 0 { AudioHardwareDestroyProcessTap(tap) }
        tap = 0
        session?.close()
        session = nil
        try? wired.setSampleRate(originalWiredRate)
    }

    private func timestamp(_ frame: Int) -> UInt32 { timestampBase &+ UInt32(truncatingIfNeeded: frame) }

    // MARK: 오디오 스레드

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
        let delay = wiredDelay.load(ordering: .relaxed)
        var frames = 0, used = false
        for buffer in UnsafeMutableAudioBufferListPointer(output) {
            let channels = Int(buffer.mNumberChannels)
            guard channels > 0, let data = buffer.mData?.assumingMemoryBound(to: Float.self) else { continue }
            // 첫 스테레오 스트림만 쓴다.
            guard !used else {
                memset(data, 0, Int(buffer.mDataByteSize))
                continue
            }
            used = true
            frames = Int(buffer.mDataByteSize) / (4 * channels)
            if testing > 0 {
                let ready = testPosition + frames <= testing
                line.process(
                    input: ready ? UnsafePointer(testTracks[0] + testPosition) : nil, inputChannels: 1,
                    output: data, outputChannels: channels, frames: frames, targetDelay: delay)
            } else {
                line.process(
                    input: sourceFrames >= frames ? sourceData : nil, inputChannels: sourceChannels,
                    output: data, outputChannels: channels, frames: frames, targetDelay: delay)
            }
        }
        guard frames > 0 else { return }

        // 같은 프레임들을 에어플레이 쪽 버퍼에도 넣는다.
        let start = written.load(ordering: .relaxed)
        let version = anchorGuard.load(ordering: .relaxed)
        anchorGuard.store(version + 1, ordering: .sequentiallyConsistent)
        anchorFrame.store(start, ordering: .sequentiallyConsistent)
        anchorHost.store(hostTime, ordering: .sequentiallyConsistent)
        anchorGuard.store(version + 2, ordering: .sequentiallyConsistent)
        let mask = Self.ringFrames - 1
        let testReady = testing > 0 && testPosition + frames <= testing
        let musicReady = testing == 0 && sourceFrames >= frames
        for i in 0..<frames {
            let at = ((start + i) & mask) * 2
            if testReady {
                ring[at] = testTracks[1][testPosition + i]
                ring[at + 1] = ring[at]
            } else if musicReady, let sourceData {
                ring[at] = sourceData[i * sourceChannels]
                ring[at + 1] = sourceData[i * sourceChannels + (sourceChannels > 1 ? 1 : 0)]
            } else {
                ring[at] = 0
                ring[at + 1] = 0
            }
        }
        written.store(start + frames, ordering: .releasing)

        if testing > 0 {
            testPosition += frames
            if testPosition >= testing {
                testPosition = 0
                testLength.store(0, ordering: .releasing)
            }
        }
    }

    // MARK: 보내는 스레드

    /// 지금 이 순간에 해당하는 프레임 번호(소수 포함)와 시계 값(초).
    private func position() -> (frame: Double, seconds: Double)? {
        for _ in 0..<100 {
            let before = anchorGuard.load(ordering: .sequentiallyConsistent)
            let frame = anchorFrame.load(ordering: .sequentiallyConsistent)
            let host = anchorHost.load(ordering: .sequentiallyConsistent)
            guard before % 2 == 0, before == anchorGuard.load(ordering: .sequentiallyConsistent) else { continue }
            guard host != 0 else { return nil }
            let now = RAOPSession.clock()
            return (Double(frame) + (now - RAOPSession.clock(host: host)) * sampleRate, now)
        }
        return nil
    }

    private func sendLoop(_ session: RAOPSession, from first: Int) {
        let size = RAOP.framesPerPacket, mask = Self.ringFrames - 1
        var samples = [Int16](repeating: 0, count: size * 2)
        var read = first, packets = 0
        while sending.load(ordering: .relaxed) {
            let available = written.load(ordering: .acquiring)
            // 너무 밀렸으면(맥이 잠깐 멈췄을 때) 밀린 만큼 건너뛴다. 프레임 번호는 그대로라 시간은 어긋나지 않는다.
            if available - read > Self.ringFrames - 4096 { read = available - size }
            while available - read >= size {
                // 1초쯤마다 "몇 번째 프레임이 언제 나야 하는지"를 알린다.
                if packets % 126 == 0, let now = position() {
                    session.sendSync(
                        timestamp: timestampBase &+ UInt32(truncatingIfNeeded: Int64(now.frame.rounded())),
                        seconds: now.seconds, first: packets == 0)
                }
                for i in 0..<(size * 2) {
                    let value = ring[((read + i / 2) & mask) * 2 + i % 2]
                    samples[i] = value.isFinite ? Int16(max(-1, min(1, value)) * 32767) : 0
                }
                session.send(samples, timestamp: timestamp(read), first: packets == 0)
                read += size
                packets += 1
            }
            usleep(4000)
        }
    }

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
