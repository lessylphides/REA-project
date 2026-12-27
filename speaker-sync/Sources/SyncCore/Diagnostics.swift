import CoreAudio
import Foundation

/// `SpeakerSync --diagnose` 에서 쓰는 점검 기능.
public enum Diagnostics {
    static let period = 1.2

    /// 지금 남아 있는 차이(ms)를 짧게 잰다.
    public static func remaining(_ engine: SyncEngine) throws -> Double {
        try Calibrator.measure(engine, pairs: 2, levels: [0.06, 0.2]).offsetMs
    }

    /// 다른 프로그램이 재생할 테스트 파일(모노 WAV)을 만든다.
    public static func writeTestFile(_ path: String, seconds: Double) throws {
        let rate = 48000
        var samples = [Int16](repeating: 0, count: Int(seconds * Double(rate)))
        let wave = Chirp.up.samples(rate: Double(rate))
        var at = 0.0
        while at + 0.2 < seconds {
            for (i, v) in wave.enumerated() { samples[Int(at * Double(rate)) + i] = Int16(v * 0.2 * 32767) }
            at += period
        }
        var data = Data()
        func put<T: FixedWidthInteger>(_ v: T) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        data.append(contentsOf: "RIFF".utf8); put(36 + bytes); data.append(contentsOf: "WAVEfmt ".utf8)
        put(UInt32(16)); put(UInt16(1)); put(UInt16(1)); put(UInt32(rate)); put(UInt32(rate * 2)); put(UInt16(2)); put(UInt16(16))
        data.append(contentsOf: "data".utf8); put(bytes)
        samples.forEach { put($0) }
        try data.write(to: URL(fileURLWithPath: path))
    }

    /// 다른 프로그램이 테스트 파일을 재생하는 동안 한 번에 한 스피커만 켜서, 실제 음악 경로의 시간 차이(ms)를 잰다.
    public static func externalOffset(_ engine: SyncEngine, seconds: Double) throws -> (offsetMs: Double, snr: [Double], peak: Float) {
        guard let mic = AudioDevice.builtInMicrophone() else { throw CalibrationError.noMicrophone }
        defer { engine.setMuted(nil) }
        _ = engine.takeInputPeak()
        var phases: [Double] = [], snrs: [Double] = []
        for muted in [SyncEngine.Speaker.bluetooth, .wired] {
            engine.setMuted(muted)
            Thread.sleep(forTimeInterval: 1.0)
            let recorder = Recorder(device: mic.id, capacity: Int((seconds + 2) * mic.sampleRate))
            try recorder.start()
            Thread.sleep(forTimeInterval: seconds)
            let recording = recorder.stop()
            let origin = Double(AudioConvertHostTimeToNanos(recorder.firstHostTime)) / 1e9
            var hits: [Arrival] = []
            var from = 0.1
            while from + period + 0.15 < seconds {
                // 한 주기 안에는 테스트음이 정확히 하나 있다. 창 끝에 걸리면 버린다.
                if let hit = Detector.firstArrival(recording, rate: mic.sampleRate, chirp: .up, window: from...(from + period)),
                    hit.snr >= Calibrator.minimumSNR
                {
                    hits.append(Arrival(time: origin + hit.time, snr: hit.snr))
                }
                from += period
            }
            guard let reference = hits.first?.time else { throw CalibrationError.notHeard(muted == .wired ? "블루투스" : "유선") }
            let offsets = hits.map { ($0.time - reference).remainder(dividingBy: period) }
            phases.append(reference + Calibrator.median(offsets))
            snrs.append(Calibrator.median(hits.map(\.snr)))
        }
        return ((phases[1] - phases[0]).remainder(dividingBy: period) * 1000, snrs, engine.takeInputPeak())
    }
}
