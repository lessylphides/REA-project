import SwiftUI
import SyncCore

struct SpeakerSyncApp: App {
    @State private var controller = Controller()

    var body: some Scene {
        MenuBarExtra {
            PanelView(controller: controller)
        } label: {
            Image(systemName: controller.phase == .calibrating ? "waveform" : controller.phase == .running ? "hifispeaker.2.fill" : "hifispeaker.2")
        }
        .menuBarExtraStyle(.window)
    }
}

struct PanelView: View {
    @Bindable var controller: Controller

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Toggle(isOn: Binding(get: { controller.enabled }, set: controller.setEnabled)) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("두 스피커 맞추기").font(.headline)
                    Text(status).font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .toggleStyle(.switch)

            if let problem = controller.problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption).foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // 멀티룸을 다시 묶으면 지연이 달라지므로, 다시 재는 버튼을 맨 위에 둔다.
            Button(action: controller.calibrate) {
                Label(measureTitle, systemImage: "arrow.triangle.2.circlepath").frame(maxWidth: .infinity)
            }
            .controlSize(.large)
            .buttonStyle(.borderedProminent)
            .keyboardShortcut("r", modifiers: .command)
            .disabled(controller.phase != .running)
            Text(measureHint).font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            if controller.outputIsElsewhere {
                HStack {
                    Text("맥 출력이 다른 장치로 되어 있습니다.").font(.caption)
                    Spacer()
                    Button("앰프로 전환", action: controller.useWiredOutput).controlSize(.small)
                }
            }

            Divider()
            picker("앰프(유선)", controller.wiredChoices, controller.wired, controller.select(wired:))
            Picker("마샬", selection: Binding(get: { controller.remote?.uid ?? "" }, set: controller.select(remote:))) {
                if controller.remote == nil { Text("선택 안 함").tag("") }
                ForEach(controller.remoteChoices) { Text($0.name).tag($0.uid) }
            }
            .disabled(controller.phase == .calibrating || controller.phase == .starting)
            if controller.usesAirPlay {
                HStack {
                    Text("마샬 음량").font(.caption)
                    Slider(value: $controller.airplayVolume, in: -30...0) { editing in
                        if !editing { controller.applyAirPlayVolume() }
                    }
                }
            }

            Divider()
            HStack {
                Text(controller.delayMs < 0 ? "마샬 늦춤" : "앰프 늦춤")
                Spacer()
                Text(String(format: "%.0f ms", abs(controller.delayMs))).monospacedDigit()
                Stepper("딜레이 조절") { controller.adjust(by: 1) } onDecrement: { controller.adjust(by: -1) }
                    .labelsHidden()
            }
            .disabled(controller.phase != .running)
            HStack {
                Text("손으로 조절").font(.caption).foregroundStyle(.secondary)
                Spacer()
                ForEach([-100, -10, 10, 100], id: \.self) { step in
                    Button(step > 0 ? "+\(step)" : "\(step)") { controller.adjust(by: Double(step)) }.controlSize(.small)
                }
            }
            .disabled(controller.phase != .running)

            Toggle("마샬이 연결될 때마다 다시 측정", isOn: $controller.calibrateOnConnect)

            if !controller.report.isEmpty {
                DisclosureGroup("측정 기록") {
                    ScrollView {
                        Text(controller.report)
                            .font(.system(size: 10, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(height: 150)
                    Button("기록 복사", action: controller.copyReport).controlSize(.small)
                }
                .font(.caption)
            }

            Divider()
            Button("종료") { NSApplication.shared.terminate(nil) }.buttonStyle(.borderless)
        }
        .padding(14)
        .frame(width: 340)
        .task {
            while !Task.isCancelled {
                controller.pollLevel()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }

    private var measureTitle: String {
        if controller.phase == .calibrating { return "측정 중…" }
        return controller.isCalibrated ? "다시 측정하기 (⌘R)" : "자동으로 맞추기 (⌘R)"
    }

    private var measureHint: String {
        let base = "테스트음이 1분쯤 납니다. 맥북을 평소 듣는 자리에 두고 조용히 해 주세요."
        guard let last = controller.lastMeasured else { return base }
        return "마지막 측정: \(last.formatted(date: .abbreviated, time: .shortened))\n" + base
    }

    private var status: String {
        switch controller.phase {
        case .off: "꺼짐"
        case .waiting(let what): what
        case .starting: "시작하는 중…"
        case .calibrating: "측정하는 중 · 조용히 해 주세요"
        case .running:
            !controller.isCalibrated ? "켜짐 · 아직 맞추지 않음" : controller.hearsAudio ? "켜짐 · 재생 중" : "켜짐 · 들어오는 소리 없음"
        }
    }

    private func picker(
        _ title: String, _ choices: [AudioDevice], _ selected: AudioDevice?, _ select: @escaping (String) -> Void
    ) -> some View {
        Picker(title, selection: Binding(get: { selected?.uid ?? "" }, set: select)) {
            if selected == nil { Text("연결 안 됨").tag("") }
            ForEach(choices) { Text($0.name).tag($0.uid) }
        }
        .disabled(controller.phase == .calibrating || controller.phase == .starting)
    }
}
