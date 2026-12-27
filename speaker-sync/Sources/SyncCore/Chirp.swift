import Accelerate
import Foundation

/// 측정용 테스트음. 주파수가 쓸고 지나가는 소리라 잡음 속에서도 도착 시각을 정확히 찾을 수 있다.
struct Chirp {
    let from: Double
    let to: Double
    let duration: Double

    static let up = Chirp(from: 800, to: 8000, duration: 0.12)
    static let down = Chirp(from: 8000, to: 800, duration: 0.12)

    func samples(rate: Double, quadrature: Bool = false) -> [Float] {
        let n = Int(duration * rate)
        return (0..<n).map { i in
            let t = Double(i) / rate
            let phase = 2 * .pi * (from * t + (to - from) * t * t / (2 * duration))
            let hann = 0.5 - 0.5 * cos(2 * .pi * Double(i) / Double(n - 1))
            return Float((quadrature ? sin(phase) : cos(phase)) * hann)
        }
    }
}

struct Arrival {
    /// 녹음 시작부터 잰 도착 시각(초).
    let time: Double
    /// 배경 대비 피크 세기.
    let snr: Double
}

enum Detector {
    /// `window`(초) 안에서 정합 필터의 포락선을 구한다. 결과의 i번째 값은 window.lowerBound + i/rate 시각.
    static func envelope(_ recording: [Float], rate: Double, chirp: Chirp, window: ClosedRange<Double>)
        -> (start: Int, values: [Float])
    {
        let i = chirp.samples(rate: rate), q = chirp.samples(rate: rate, quadrature: true)
        let start = max(0, Int(window.lowerBound * rate))
        let end = min(recording.count - i.count, Int(window.upperBound * rate))
        guard end > start else { return (start, []) }
        let n = end - start
        var re = [Float](repeating: 0, count: n), im = re, out = re
        recording.withUnsafeBufferPointer { r in
            let base = r.baseAddress! + start
            vDSP_conv(base, 1, i, 1, &re, 1, vDSP_Length(n), vDSP_Length(i.count))
            vDSP_conv(base, 1, q, 1, &im, 1, vDSP_Length(n), vDSP_Length(q.count))
        }
        vDSP_vdist(re, 1, im, 1, &out, 1, vDSP_Length(n))
        return (start, out)
    }

    /// 가장 먼저 도착한 직접음을 찾는다. 반사음이 더 클 수 있어 최댓값 대신 `threshold` 이상인 첫 피크를 쓴다.
    ///
    /// `window`에 다른 스피커의 테스트음이 들어오면 안 된다. 그쪽이 훨씬 크면 새어 나온 값이 진짜 피크를 덮는다.
    static func firstArrival(
        _ recording: [Float], rate: Double, chirp: Chirp, window: ClosedRange<Double>, threshold: Float = 0.5
    ) -> Arrival? {
        let (start, env) = envelope(recording, rate: rate, chirp: chirp, window: window)
        guard env.count > 2, let top = env.max(), top > 0 else { return nil }
        let floor = max(env.sorted()[env.count / 2], .leastNormalMagnitude)
        for i in 1..<(env.count - 1) where env[i] >= threshold * top && env[i] >= env[i - 1] && env[i] > env[i + 1] {
            let (a, b, c) = (Double(env[i - 1]), Double(env[i]), Double(env[i + 1]))
            let shift = 0.5 * (a - c) / (a - 2 * b + c)
            return Arrival(time: (Double(start + i) + shift) / rate, snr: b / Double(floor))
        }
        return nil
    }
}
