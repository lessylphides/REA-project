import XCTest
@testable import SyncCore

final class DetectorTests: XCTestCase {
    let rate = 44100.0

    /// 지정한 시각(초)과 세기로 테스트음을 섞은 가짜 녹음을 만든다.
    func recording(_ hits: [(Chirp, Double, Float)], noise: Float = 0, seconds: Double = 1.5) -> [Float] {
        var generator = SystemRandomNumberGenerator()
        var out = (0..<Int(seconds * rate)).map { _ in noise * Float.random(in: -1...1, using: &generator) }
        for (chirp, time, gain) in hits {
            // 샘플 사이에 걸친 도착 시각도 흉내 내기 위해 8배로 만들어 솎아낸다.
            let fine = chirp.samples(rate: rate * 8)
            let start = Int((time * rate * 8).rounded())
            for (i, value) in fine.enumerated() where (start + i) % 8 == 0 {
                out[(start + i) / 8] += value * gain
            }
        }
        return out
    }

    func testFindsArrivalWithinTenthOfMillisecond() throws {
        for time in [0.2, 0.2345678, 0.41234] {
            let hit = try XCTUnwrap(
                Detector.firstArrival(recording([(.up, time, 0.1)]), rate: rate, chirp: .up, window: 0...1))
            XCTAssertEqual(hit.time, time, accuracy: 0.0001)
        }
    }

    func testSurvivesNoiseLouderThanSignal() throws {
        let hit = try XCTUnwrap(
            Detector.firstArrival(recording([(.down, 0.3, 0.05)], noise: 0.1), rate: rate, chirp: .down, window: 0...1))
        XCTAssertEqual(hit.time, 0.3, accuracy: 0.0003)
        XCTAssertGreaterThan(hit.snr, Calibrator.minimumSNR)
    }

    func testPrefersDirectSoundOverLouderReflection() throws {
        let audio = recording([(.up, 0.3, 0.07), (.up, 0.312, 0.1)])
        let hit = try XCTUnwrap(Detector.firstArrival(audio, rate: rate, chirp: .up, window: 0...1))
        XCTAssertEqual(hit.time, 0.3, accuracy: 0.0002)
    }

    // MARK: 같은 테스트음이 여러 스피커에서 나올 때 (멀티룸)

    func testSeveralSpeakersPicksTheEarliest() throws {
        let cases: [[(Chirp, Double, Float)]] = [
            [(.down, 0.300, 0.08), (.down, 0.309, 0.1), (.down, 0.321, 0.06)],
            [(.down, 0.300, 0.06), (.down, 0.309, 0.1), (.down, 0.321, 0.1)],
            [(.down, 0.300, 0.1), (.down, 0.340, 0.1), (.down, 0.380, 0.1)],
            [(.down, 0.300, 0.1), (.down, 0.302, 0.1), (.down, 0.304, 0.1)],
        ]
        for hits in cases {
            let audio = recording(hits, noise: 0.02)
            let hit = try XCTUnwrap(Detector.firstArrival(audio, rate: rate, chirp: .down, window: 0...1))
            XCTAssertEqual(hit.time, 0.3, accuracy: 0.0002)
            XCTAssertGreaterThan(hit.snr, Calibrator.minimumSNR)
        }
    }

    /// 가장 큰 소리의 절반에 못 미치는 앞선 소리는 건너뛴다. (반사음보다 작은 직접음과 구별할 수 없기 때문)
    func testSkipsEarlySpeakerQuieterThanHalf() throws {
        let audio = recording([(.down, 0.300, 0.03), (.down, 0.309, 0.1), (.down, 0.321, 0.05)], noise: 0.02)
        let hit = try XCTUnwrap(Detector.firstArrival(audio, rate: rate, chirp: .down, window: 0...1))
        XCTAssertEqual(hit.time, 0.309, accuracy: 0.0002)
    }

    /// 두 스피커 소리가 거의 겹쳐도(0.5ms 이내) 결과는 그 둘에서 0.2ms 넘게 벗어나지 않는다.
    func testNearlySimultaneousSpeakersStayWithinAFractionOfAMillisecond() throws {
        for gap in [0.0001, 0.00012, 0.0002, 0.0005] {
            let audio = recording([(.down, 0.3, 0.1), (.down, 0.3 + gap, 0.1)])
            let hit = try XCTUnwrap(Detector.firstArrival(audio, rate: rate, chirp: .down, window: 0...1))
            XCTAssertGreaterThan(hit.time, 0.3 - 0.0002)
            XCTAssertLessThan(hit.time, 0.3 + gap + 0.0002)
        }
    }

    func testDoesNotConfuseTheTwoSpeakers() throws {
        let audio = recording([(.up, 0.3, 0.1), (.down, 0.5, 0.1)])
        let up = try XCTUnwrap(Detector.firstArrival(audio, rate: rate, chirp: .up, window: 0...1))
        let down = try XCTUnwrap(Detector.firstArrival(audio, rate: rate, chirp: .down, window: 0...1))
        XCTAssertEqual(up.time, 0.3, accuracy: 0.0002)
        XCTAssertEqual(down.time, 0.5, accuracy: 0.0002)
    }

    func testNoiseAloneIsRejected() {
        let hit = Detector.firstArrival(recording([], noise: 0.1), rate: rate, chirp: .up, window: 0...1)
        XCTAssertLessThan(hit?.snr ?? 0, Calibrator.minimumSNR)
    }

    func testMedian() {
        XCTAssertEqual(Calibrator.median([3, 1, 2]), 2)
        XCTAssertEqual(Calibrator.median([4, 1, 2, 3]), 2.5)
    }
}
