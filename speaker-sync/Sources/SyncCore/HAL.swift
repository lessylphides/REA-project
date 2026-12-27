import CoreAudio
import Foundation

public struct HALError: LocalizedError {
    public let operation: String
    public let status: OSStatus

    public var errorDescription: String? {
        let bytes = withUnsafeBytes(of: status.bigEndian) { Array($0) }
        let code = bytes.allSatisfy { (32...126).contains($0) }
            ? "'\(String(decoding: bytes, as: UTF8.self))'" : "\(status)"
        return "\(operation) 실패 (\(code))"
    }
}

func check(_ status: OSStatus, _ operation: String) throws {
    guard status == noErr else { throw HALError(operation: operation, status: status) }
}

/// Core Audio 속성 접근을 위한 얇은 래퍼.
public enum HAL {
    public static let system = AudioObjectID(kAudioObjectSystemObject)

    static func address(
        _ selector: AudioObjectPropertySelector,
        _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
    ) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    static func get<T>(
        _ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
        _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal, default initial: T
    ) -> T? {
        var addr = address(selector, scope)
        var value = initial
        var size = UInt32(MemoryLayout<T>.size)
        let status = withUnsafeMutablePointer(to: &value) {
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0)
        }
        return status == noErr ? value : nil
    }

    static func set<T>(
        _ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ value: T, _ operation: String
    ) throws {
        var addr = address(selector)
        var value = value
        try check(
            withUnsafePointer(to: &value) {
                AudioObjectSetPropertyData(object, &addr, 0, nil, UInt32(MemoryLayout<T>.size), $0)
            }, operation)
    }

    static func objects(
        _ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
        _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
    ) -> [AudioObjectID] {
        var addr = address(selector, scope)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
        var result = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard AudioObjectGetPropertyData(object, &addr, 0, nil, &size, &result) == noErr else { return [] }
        return Array(result.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }

    static func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
        let value: Unmanaged<CFString>?? = get(object, selector, default: nil)
        return value??.takeRetainedValue() as String?
    }

    public static var defaultOutput: AudioObjectID? {
        return HAL.get(system, kAudioHardwarePropertyDefaultOutputDevice, default: AudioObjectID(0))
    }

    public static func setDefaultOutput(_ id: AudioObjectID) throws {
        try set(system, kAudioHardwarePropertyDefaultOutputDevice, id, "기본 출력 변경")
    }
}

public struct AudioDevice: Identifiable, Hashable, Sendable {
    public let id: AudioObjectID
    public let uid: String
    public let name: String
    public let transport: UInt32
    public let hasOutput: Bool
    public let hasInput: Bool

    init?(_ id: AudioObjectID) {
        guard let uid = HAL.string(id, kAudioDevicePropertyDeviceUID) else { return nil }
        self.id = id
        self.uid = uid
        name = HAL.string(id, kAudioObjectPropertyName) ?? uid
        transport = HAL.get(id, kAudioDevicePropertyTransportType, default: UInt32(0)) ?? 0
        hasOutput = !HAL.objects(id, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).isEmpty
        hasInput = !HAL.objects(id, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput).isEmpty
    }

    public var isBluetooth: Bool {
        transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
    }
    public var isBuiltIn: Bool { transport == kAudioDeviceTransportTypeBuiltIn }
    public var isAggregate: Bool { transport == kAudioDeviceTransportTypeAggregate }
    public var sampleRate: Double {
        HAL.get(id, kAudioDevicePropertyNominalSampleRate, default: Float64(0)) ?? 0
    }
    func setSampleRate(_ rate: Double) throws {
        guard sampleRate != rate else { return }
        try HAL.set(id, kAudioDevicePropertyNominalSampleRate, Float64(rate), "\(name) 샘플레이트 변경")
        for _ in 0..<40 where sampleRate != rate { Thread.sleep(forTimeInterval: 0.05) }
    }
    /// 장치가 스스로 보고하는 출력 지연(ms). macOS는 이 값만큼 이미 보정한다.
    public var reportedLatencyMs: Double {
        let frames = HAL.get(id, kAudioDevicePropertyLatency, kAudioObjectPropertyScopeOutput, default: UInt32(0)) ?? 0
        return sampleRate > 0 ? Double(frames) / sampleRate * 1000 : 0
    }
    var outputChannels: Int {
        HAL.objects(id, kAudioDevicePropertyStreams, kAudioObjectPropertyScopeOutput).reduce(0) {
            $0 + Int(HAL.get($1, kAudioStreamPropertyVirtualFormat, default: AudioStreamBasicDescription())?.mChannelsPerFrame ?? 0)
        }
    }

    public static func all() -> [AudioDevice] {
        HAL.objects(HAL.system, kAudioHardwarePropertyDevices).compactMap(AudioDevice.init)
    }
    public static func find(uid: String) -> AudioDevice? { all().first { $0.uid == uid } }
    /// 측정용 마이크. 아이폰 마이크 같은 무선 입력은 지연이 불안정하므로 내장 마이크만 쓴다.
    public static func builtInMicrophone() -> AudioDevice? { all().first { $0.hasInput && $0.isBuiltIn } }
}
