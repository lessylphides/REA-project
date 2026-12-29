import AVFoundation
import SyncCore

/// 개발용: 화면 없이 측정하고 결과를 출력한다. README의 "점검" 참고.
func diagnose() {
    setvbuf(stdout, nil, _IOLBF, 0)
    let answered = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { _ in answered.signal() }
    answered.wait()
    let devices = AudioDevice.all()
    // --line: 블루투스 대신 맥북 이어폰 구멍(스피커의 AUX로 선을 이은 것)을 두 번째 스피커로 쓴다.
    let line = CommandLine.arguments.contains("--line")
    guard let wired = devices.first(where: { $0.id == HAL.defaultOutput }), !wired.isBluetooth, !(line && wired.isBuiltIn),
        let bluetooth = devices.first(where: { $0.hasOutput && (line ? $0.isBuiltIn : $0.isBluetooth) })
    else {
        return print(line ? "맥 출력을 앰프(유선)로 둔 채로 실행해 주세요. 이어폰 구멍 출력도 있어야 합니다." : "유선 출력과 블루투스 스피커가 모두 필요합니다.")
    }
    let file = NSTemporaryDirectory() + "speakersync-test.wav"
    defer { try? FileManager.default.removeItem(atPath: file) }
    do {
        print("before: wired \(wired.sampleRate)Hz, \(bluetooth.name) \(bluetooth.sampleRate)Hz, reported \(bluetooth.reportedLatencyMs)ms")
        // --soak 초: 한 번만 맞추고, 그 시간 동안 싱크가 유지되는지 45초마다 본다.
        let soak = CommandLine.arguments.firstIndex(of: "--soak").flatMap { Double(CommandLine.arguments[$0 + 1]) }
        for round in 1...(soak == nil ? 2 : 1) {
            let engine = try SyncEngine.startSettled(wired: wired, bluetooth: bluetooth)
            defer { engine.stop() }
            let result = try Calibrator.calibrate(engine)
            print(String(format: "round %d: delay=%.2fms remaining=%.2fms spread=%.2fms snr=%.0f/%.0f reported=%.1fms bt=%.0fHz wired=%.0fHz",
                round, engine.delayMs, result.offsetMs, result.spreadMs, result.wiredSNR, result.bluetoothSNR,
                bluetooth.reportedLatencyMs, bluetooth.sampleRate, wired.sampleRate))
            if let soak {
                let began = Date()
                while Date().timeIntervalSince(began) < soak {
                    print(String(format: "t=%3.0fs remaining=%.2fms", Date().timeIntervalSince(began), try Diagnostics.remaining(engine)))
                    Thread.sleep(forTimeInterval: 40)
                }
            } else if round == 2 {
                try checkOtherApp(engine, file, "other app")
            }
        }
        print("after: wired \(wired.sampleRate)Hz, bluetooth \(bluetooth.sampleRate)Hz")
    } catch { print("error:", error.localizedDescription) }
}

private func checkOtherApp(_ engine: SyncEngine, _ file: String, _ label: String) throws {
    try Diagnostics.writeTestFile(file, seconds: 24)
    let player = Process()
    player.executableURL = URL(fileURLWithPath: "/usr/bin/afplay")
    player.arguments = [file]
    try player.run()
    defer { player.terminate() }
    Thread.sleep(forTimeInterval: 1)
    let check = try Diagnostics.externalOffset(engine, seconds: 6.5)
    print(String(format: "%@: offset=%.2fms snr=%.0f/%.0f tapPeak=%.3f", label, check.offsetMs, check.snr[0], check.snr[1], check.peak))
}
