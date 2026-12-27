import XCTest
@testable import SyncCore

final class CalibratorTests: XCTestCase {
    let rate = 44100.0, start = 0.35
    let schedule = Schedule(pairs: 3)

    /// 스피커별 지연(초)과 세기로 가짜 마이크 녹음을 만든다. `speed`가 1보다 작으면 블루투스가 느리게 재생한다.
    /// `others`는 같은 블루투스 테스트음을 함께 내는 멀티룸 스피커들: (첫 스피커보다 늦는 시간(초), 상대 세기).
    func record(
        wired: Double, bluetooth: Double, levels: [Float], noise: Float = 0.0005, speed: Double = 1,
        others: [(Double, Float)] = []
    ) -> [Float] {
        var out = (0..<Int((schedule.duration + 7) * rate)).map { _ in Float.random(in: -noise...noise) }
        let tracks = schedule.tracks(rate: rate, levels: levels)
        let wiredAt = Int((start + wired) * rate)
        for i in tracks[0].indices where wiredAt + i < out.count { out[wiredAt + i] += tracks[0][i] }
        for (later, gain) in [(0.0, Float(1))] + others {
            for i in 0..<Int(Double(tracks[1].count) / speed) {
                let source = Int(Double(i) * speed), at = Int((start + bluetooth + later) * rate) + i
                if source < tracks[1].count, at >= 0, at < out.count { out[at] += tracks[1][source] * gain }
            }
        }
        return out
    }

    func analyze(_ recording: [Float]) throws -> SyncCore.Measurement {
        try Calibrator.analyze(recording, rate: rate, start: start, schedule: schedule, names: ["유선", "블루투스"])
    }

    func testMeasuresOffset() throws {
        let result = try analyze(record(wired: 0.03, bluetooth: 0.31, levels: [0.1, 0.1]))
        XCTAssertEqual(result.offsetMs, 280, accuracy: 0.1)
        XCTAssertLessThan(result.spreadMs, 0.1)
    }

    func testNegativeOffsetWhenWiredIsLater() throws {
        XCTAssertEqual(try analyze(record(wired: 0.3, bluetooth: 0.25, levels: [0.1, 0.1])).offsetMs, -50, accuracy: 0.1)
    }

    /// 실제로 겪은 문제: 유선이 40배 이상 크면 블루투스 대신 유선 소리를 잡았다.
    func testQuietBluetoothNextToLoudWiredSpeaker() throws {
        let result = try analyze(record(wired: 0.26, bluetooth: 0.36, levels: [0.4, 0.008]))
        XCTAssertEqual(result.offsetMs, 100, accuracy: 0.2)
    }

    /// 실제로 겪은 문제: 48kHz 신호를 스피커가 44.1kHz로 재생했다.
    func testDetectsSampleRateMismatch() {
        let recording = record(wired: 0.03, bluetooth: 0.1, levels: [0.1, 0.1], speed: 44100.0 / 48000.0)
        XCTAssertThrowsError(try analyze(recording)) { XCTAssertEqual($0 as? CalibrationError, .speedMismatch("블루투스")) }
    }

    // MARK: 멀티룸처럼 지연이 큰 경우

    func testMeasuresMultiRoomSizedOffset() throws {
        let result = try analyze(record(wired: 0.03, bluetooth: 2.53, levels: [0.1, 0.1]))
        XCTAssertEqual(result.offsetMs, 2500, accuracy: 0.1)
        XCTAssertLessThan(result.spreadMs, 0.1)
    }

    /// 실제로 겪은 값: 에어플레이로 보낸 마샬 묶음은 귀로 맞췄을 때 2910ms쯤 늦었다.
    func testMeasuresTheDelayFoundByEar() throws {
        let first = try analyze(record(wired: 0.02, bluetooth: 2.93, levels: [0.1, 0.05], others: [(0.006, 0.8), (0.015, 0.6)]))
        XCTAssertEqual(first.offsetMs, 2910, accuracy: 0.2)
        // 그만큼 앰프를 늦춘 뒤의 확인 측정
        let confirm = Schedule(pairs: Calibrator.verifyPairs)
        XCTAssertLessThanOrEqual(confirm.duration, schedule.duration)
        let after = try analyze(record(wired: 2.93, bluetooth: 2.932, levels: [0.1, 0.05], others: [(0.006, 0.8)]))
        XCTAssertEqual(after.offsetMs, 2, accuracy: 0.2)
    }

    func testMeasuresOffsetAtTheLimit() throws {
        let limit = SyncEngine.maximumDelaySeconds
        XCTAssertEqual(limit, 5.0)
        let result = try analyze(record(wired: 0.05, bluetooth: 0.05 + limit, levels: [0.1, 0.1]))
        XCTAssertEqual(result.offsetMs, limit * 1000, accuracy: 0.1)
    }

    /// 확인 측정: 유선을 늦춘 뒤에는 두 소리가 모두 늦게, 거의 같이 도착한다.
    func testConfirmsAfterWiredIsDelayed() throws {
        let result = try analyze(record(wired: 2.80, bluetooth: 2.8012, levels: [0.3, 0.02]))
        XCTAssertEqual(result.offsetMs, 1.2, accuracy: 0.2)
    }

    /// 조용한 블루투스가 가장 늦게 도착해도, 바로 뒤에 나오는 큰 유선 테스트음을 대신 잡으면 안 된다.
    func testLateQuietBluetoothIsNotMaskedByNextWiredChirp() throws {
        let latest = SyncEngine.maximumDelaySeconds + 0.25
        let result = try analyze(record(wired: 0.01, bluetooth: latest, levels: [0.4, 0.008]))
        XCTAssertEqual(result.offsetMs, (latest - 0.01) * 1000, accuracy: 0.2)
    }

    func testTooLateToMeasureIsReportedNotGuessed() {
        XCTAssertThrowsError(try analyze(record(wired: 0.03, bluetooth: SyncEngine.maximumDelaySeconds + 0.45, levels: [0.1, 0.1]))) {
            XCTAssertEqual($0 as? CalibrationError, .notHeard("블루투스"))
        }
    }

    func testScheduleLeavesRoomForTheSlowestSpeaker() {
        let latest = Schedule.window.upperBound + Chirp.up.duration
        XCTAssertGreaterThanOrEqual(Schedule.window.upperBound, SyncEngine.maximumDelaySeconds + 0.25)
        // 가장 늦은 테스트음이 끝난 뒤에야 다른 스피커의 구간이 시작된다.
        XCTAssertGreaterThan(Schedule.slot + Schedule.window.lowerBound, latest + 0.1)
        // 마지막 테스트음도 재생(=녹음)이 끝나기 전에 도착한다.
        let last = schedule.emission(speaker: 1, pair: schedule.pairs - 1)
        XCTAssertGreaterThan(schedule.duration, last + latest + 0.1)
        // 테스트 버퍼와 딜레이 버퍼가 충분히 크다.
        XCTAssertLessThanOrEqual(Schedule(pairs: Calibrator.maximumPairs).duration, SyncEngine.maximumTestSeconds)
        for rate in [44100.0, 48000.0, 96000.0] {
            let frames = Int(SyncEngine.maximumDelaySeconds * rate)
            XCTAssertGreaterThanOrEqual(DelayLine(minimumCapacity: frames).maximumDelay, frames)
        }
    }

    // MARK: 마샬 3대가 같은 테스트음을 낼 때

    /// 세 대가 조금씩 다른 시각에 들리면 가장 먼저 들린 스피커에 맞춘다.
    func testThreeBluetoothSpeakersUseTheEarliest() throws {
        let recording = record(
            wired: 0.03, bluetooth: 1.83, levels: [0.1, 0.1], others: [(0.009, 1.2), (0.021, 0.7)])
        let result = try analyze(recording)
        XCTAssertEqual(result.offsetMs, 1800, accuracy: 0.2)
        XCTAssertLessThan(result.spreadMs, 0.2)
    }

    /// 먼저 들리지만 훨씬 작은(절반 미만) 스피커는 건너뛰고, 크게 들리는 스피커에 매번 똑같이 맞춘다.
    func testFaintEarlySpeakerIsSkippedConsistently() throws {
        let recording = record(
            wired: 0.03, bluetooth: 1.83, levels: [0.1, 0.03], noise: 0.002, others: [(0.012, 3.5), (0.030, 2.0)])
        let result = try analyze(recording)
        XCTAssertEqual(result.offsetMs, 1812, accuracy: 0.2)
        XCTAssertLessThan(result.spreadMs, 0.2)
    }

    /// 두 대의 크기가 딱 경계(절반)라 측정마다 다른 스피커를 잡을 수 있으면, 틀린 값을 쓰지 않고 실패한다.
    func testAmbiguousSpeakersNeverGiveAnInBetweenValue() {
        for _ in 0..<4 {
            let recording = record(wired: 0.03, bluetooth: 1.83, levels: [0.1, 0.05], noise: 0.002, others: [(0.009, 2.0)])
            do {
                let offset = try analyze(recording).offsetMs
                XCTAssertTrue(abs(offset - 1800) < 0.3 || abs(offset - 1809) < 0.3, "\(offset)")
            } catch {
                XCTAssertEqual(error as? CalibrationError, .unstable)
            }
        }
    }

    // MARK: 튄 값과 흔들리는 값

    /// `schedule`의 `pair`번째 블루투스 테스트음 자리에 가짜 소리를 `seconds`만큼 늦게 덧붙인다.
    func addStray(_ recording: inout [Float], pair: Int, after seconds: Double, gain: Float) {
        let wave = Chirp.down.samples(rate: rate)
        let at = Int((start + schedule.emission(speaker: 1, pair: pair) + seconds) * rate)
        for (i, value) in wave.enumerated() { recording[at + i] += value * gain }
    }

    /// 실제로 겪은 문제: 한 번 튄 값 때문에 측정 전체가 실패했다. 나머지가 서로 맞으면 그 값을 쓴다.
    func testOneStrayValueDoesNotSpoilTheRest() throws {
        var recording = record(wired: 0.03, bluetooth: 1.33, levels: [0.1, 0.1])
        addStray(&recording, pair: 1, after: 0.9, gain: 0.5)  // 둘째 테스트음보다 0.4초 먼저, 훨씬 크게
        let analysis = Calibrator.inspect(recording, rate: rate, start: start, schedule: schedule, names: ["유선", "블루투스"])
        let result = try analysis.result.get()
        XCTAssertEqual(result.offsetMs, 1300, accuracy: 0.2)
        XCTAssertEqual(result.used, 2)
        XCTAssertEqual(result.total, 3)
        let summary = analysis.summary(names: ["앰프", "Multi"])
        XCTAssertTrue(summary.contains("Multi 지연ms(세기): ") && summary.contains("차이ms: "), summary)
        XCTAssertTrue(summary.contains("2/3회 일치"), summary)
    }

    /// 에어플레이처럼 재생 시각이 몇 ms 흔들리는 스피커는 허용 폭을 넓혀야 맞출 수 있다.
    func testJitteryRemoteNeedsWiderTolerance() throws {
        var recording = record(wired: 0.03, bluetooth: 1.33, levels: [0.1, 0])
        for (pair, jitter) in [0.0, 0.005, -0.004].enumerated() { addStray(&recording, pair: pair, after: 1.33 + jitter, gain: 0.1) }
        XCTAssertThrowsError(try analyze(recording)) { XCTAssertEqual($0 as? CalibrationError, .unstable) }
        let loose = try Calibrator.analyze(
            recording, rate: rate, start: start, schedule: schedule, names: ["유선", "에어플레이"], toleranceMs: 8)
        XCTAssertEqual(loose.offsetMs, 1300, accuracy: 0.3)
        XCTAssertEqual(loose.used, 3)
        XCTAssertEqual(loose.spreadMs, 5, accuracy: 0.3)
    }

    /// 값이 이리저리 흩어지기만 하면(한쪽으로 계속 늘지 않으면) 속도 문제가 아니라 불안정으로 알린다.
    func testScatteredValuesAreUnstableNotSpeedMismatch() {
        var recording = record(wired: 0.03, bluetooth: 1.33, levels: [0.1, 0])
        for (pair, jitter) in [0.0, 0.06, -0.05].enumerated() { addStray(&recording, pair: pair, after: 1.33 + jitter, gain: 0.1) }
        let analysis = Calibrator.inspect(recording, rate: rate, start: start, schedule: schedule, names: ["유선", "블루투스"])
        XCTAssertEqual(analysis.result.mapError { $0 }.failure, .unstable)
        XCTAssertTrue(analysis.summary(names: ["앰프", "Multi"]).contains("실패"))
    }

    func testReportsWhichSpeakerIsSilent() {
        XCTAssertThrowsError(try analyze(record(wired: 0.03, bluetooth: 0.3, levels: [0.1, 0]))) {
            XCTAssertEqual($0 as? CalibrationError, .notHeard("블루투스"))
        }
    }
}

private extension Result {
    var failure: Failure? { if case .failure(let error) = self { error } else { nil } }
}

final class DelayLineTests: XCTestCase {
    /// 512프레임씩 나눠 처리해 실제 오디오 콜백처럼 돌린다.
    func run(_ line: DelayLine, _ input: [Float], delay: Int, channels: Int = 2) -> [Float] {
        var output = [Float](repeating: .nan, count: input.count * channels)
        for at in stride(from: 0, to: input.count, by: 512) {
            let frames = min(512, input.count - at)
            input.withUnsafeBufferPointer { i in
                output.withUnsafeMutableBufferPointer { o in
                    line.process(
                        input: i.baseAddress! + at, inputChannels: 1, output: o.baseAddress! + at * channels,
                        outputChannels: channels, frames: frames, targetDelay: delay)
                }
            }
        }
        return output
    }

    func testDelaysByExactFrameCount() {
        let input = (0..<6000).map { Float($0 + 1) }
        for delay in [0, 1, 511, 512, 4410] {
            let output = run(DelayLine(minimumCapacity: 44100, delay: delay), input, delay: delay)
            XCTAssertEqual(output[2 * 5999], Float(6000 - delay))
            XCTAssertEqual(output[2 * 5999 + 1], Float(6000 - delay))
            if delay > 0 { XCTAssertEqual(output[2 * (delay - 1)], 0) }
            XCTAssertEqual(output[2 * delay], 1)
        }
    }

    func testChangingDelayDoesNotClick() {
        let line = DelayLine(minimumCapacity: 44100)
        let tone = (0..<20000).map { Float(sin(2 * .pi * 200 * Double($0) / 44100)) }
        let output = run(line, Array(tone[..<10000]), delay: 0) + run(line, Array(tone[10000...]), delay: 4400)
        let left = stride(from: 0, to: output.count, by: 2).map { output[$0] }
        let jump = zip(left.dropFirst(), left).map { abs($0 - $1) }.max()!
        XCTAssertLessThan(jump, 0.035)  // 200Hz 사인파 자체의 최대 변화량은 약 0.028
        XCTAssertEqual(left[19999], tone[19999 - 4400], accuracy: 0.0001)
    }

    func testMultichannelOutputLeavesExtraChannelsSilent() {
        let output = run(DelayLine(minimumCapacity: 1000), [1, 1, 1, 1], delay: 0, channels: 4)
        XCTAssertEqual(Array(output[0..<4]), [1, 1, 0, 0])
    }
}
