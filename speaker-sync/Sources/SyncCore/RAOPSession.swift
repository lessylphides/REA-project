import CoreAudio
import CryptoKit
import Foundation
import Network
import Synchronization

/// 네트워크에서 찾은 에어플레이 스피커(또는 MULTI로 묶은 스피커 묶음).
public struct AirPlayDevice: Identifiable, Hashable, Sendable {
    /// 네트워크에 알려진 이름. 보통 "기기번호@보이는 이름" 꼴이다.
    public let serviceName: String
    public let txt: [String: String]
    let endpoint: NWEndpoint

    public var id: String { serviceName }
    public var uid: String { "airplay:" + serviceName }
    public var name: String {
        serviceName.firstIndex(of: "@").map { String(serviceName[serviceName.index(after: $0)...]) } ?? serviceName
    }
}

/// 같은 네트워크의 에어플레이 스피커 목록을 지켜본다. 처음 쓰면 macOS가 "로컬 네트워크" 권한을 묻는다.
public final class AirPlayBrowser {
    private let browser: NWBrowser

    public init(onChange: @escaping ([AirPlayDevice]) -> Void) {
        browser = NWBrowser(for: .bonjourWithTXTRecord(type: "_raop._tcp", domain: nil), using: NWParameters())
        browser.browseResultsChangedHandler = { results, _ in
            let devices = results.compactMap { result -> AirPlayDevice? in
                guard case .service(let name, _, _, _) = result.endpoint else { return nil }
                var txt: [String: String] = [:]
                if case .bonjour(let record) = result.metadata { txt = record.dictionary }
                return AirPlayDevice(serviceName: name, txt: txt, endpoint: result.endpoint)
            }
            onChange(devices.sorted { $0.name < $1.name })
        }
        browser.start(queue: .main)
    }

    deinit { browser.cancel() }
}

public enum AirPlayError: LocalizedError, Equatable {
    case unreachable(String)
    case refused(step: String, status: Int)
    case passwordProtected
    case network(String)
    case sampleRate(String)

    public var errorDescription: String? {
        switch self {
        case .unreachable(let name): "\(name)에 연결할 수 없습니다. 같은 와이파이에 있는지, 스피커가 켜져 있는지 확인해 주세요."
        case .refused(let step, let status):
            status == 453
                ? "스피커가 다른 기기의 소리를 재생하는 중이라 연결을 받지 않습니다."
                : "스피커가 연결을 받지 않았습니다. (\(step), \(status))"
        case .passwordProtected: "암호가 걸린 에어플레이 스피커는 아직 지원하지 않습니다."
        case .network(let what): "네트워크 오류: \(what)"
        case .sampleRate(let name): "\(name)을(를) 44.1kHz로 바꿀 수 없습니다. 에어플레이는 44.1kHz만 보낼 수 있습니다."
        }
    }
}

/// 에어플레이 1 스피커 하나와의 연결. 만들 때 연결하고, `record` 뒤부터 소리 패킷을 보낸다.
final class RAOPSession: @unchecked Sendable {
    /// 보낸 소리가 스피커에서 나기까지의 시간(프레임). 스피커가 더 큰 값을 요구하면 그 값을 쓴다.
    private(set) var latencyFrames: UInt32
    private let name: String

    private var rtsp: Int32 = -1
    private let rtspLock = NSLock()
    private var cseq = 0
    private var url = ""
    private var sessionID: String?
    private var commonHeaders: [(String, String)] = []

    private var audio: Int32 = -1, control: Int32 = -1, timing: Int32 = -1
    private var audioAddress = sockaddr_in(), controlAddress = sockaddr_in()
    private var key: (key: [UInt8], iv: [UInt8])?
    private let ssrc = UInt32.random(in: .min ... .max)
    private var sequence = UInt16.random(in: .min ... .max)

    private static let backlogSize = 1024
    private var backlog = [(sequence: UInt16, packet: [UInt8])?](repeating: nil, count: backlogSize)
    private let backlogLock = NSLock()

    private let running = Atomic<Bool>(true)
    private let failed = Atomic<Bool>(false)
    var hasFailed: Bool { failed.load(ordering: .relaxed) }
    private let timingCount = Atomic<Int>(0), resendCount = Atomic<Int>(0)
    /// 스피커가 시계를 물어 온 횟수. 0이면 스피커가 우리 시각 안내를 따르지 않는 것이다.
    var timingRequests: Int { timingCount.load(ordering: .relaxed) }
    var resendRequests: Int { resendCount.load(ordering: .relaxed) }

    /// 스피커와 우리 쪽이 함께 쓰는 시계(초). 맥이 켜진 뒤 흐른 시간이다.
    static func clock(host: UInt64 = AudioGetCurrentHostTime()) -> Double {
        Double(AudioConvertHostTimeToNanos(host)) / 1e9
    }

    init(device: AirPlayDevice, latencySeconds: Double) throws {
        name = device.name
        latencyFrames = UInt32(latencySeconds * RAOP.sampleRate)
        do { try connect(device) } catch {
            close()
            throw error
        }
    }

    deinit { close() }

    private func connect(_ device: AirPlayDevice) throws {
        if device.txt["pw"]?.lowercased() == "true" { throw AirPlayError.passwordProtected }
        guard let (host, port) = Self.resolve(device.endpoint) else { throw AirPlayError.unreachable(name) }

        rtsp = try Self.tcpSocket(host: host, port: port, name: name)
        let local = Self.localAddress(rtsp)
        let sessionNumber = String(format: "%010u", UInt32.random(in: .min ... .max))
        url = "rtsp://\(host)/\(sessionNumber)"
        commonHeaders = [
            ("Client-Instance", String(format: "%016llX", UInt64.random(in: .min ... .max))),
            ("DACP-ID", String(format: "%016llX", UInt64.random(in: .min ... .max))),
            ("Active-Remote", String(UInt32.random(in: .min ... .max))),
        ]

        let (protection, needsAuthSetup) = RAOP.protection(et: device.txt["et"])
        if needsAuthSetup {
            // 인증 칩이 든 스피커는 소리를 받기 전에 이 인사를 기다린다. 답은 쓰지 않는다.
            let hello = [UInt8(1)] + Array(Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation)
            _ = try exchange("POST", url: "/auth-setup", contentType: "application/octet-stream", body: hello, step: "인증")
        }
        var wrapped: (rsaKey: [UInt8], iv: [UInt8])?
        if protection == .rsa {
            let aes = (0..<16).map { _ in UInt8.random(in: .min ... .max) }, iv = (0..<16).map { _ in UInt8.random(in: .min ... .max) }
            guard let rsaKey = RAOP.wrapKey(aes) else { throw AirPlayError.network("암호화 준비 실패") }
            key = (aes, iv)
            wrapped = (rsaKey, iv)
        }

        // 스피커는 연결을 받자마자 시계를 물어 오므로, 답할 준비를 먼저 해 둔다.
        let timingSocket = try Self.udpSocket(), controlSocket = try Self.udpSocket(), audioSocket = try Self.udpSocket()
        (timing, control, audio) = (timingSocket.0, controlSocket.0, audioSocket.0)
        let (timingPort, controlPort) = (timingSocket.1, controlSocket.1)
        let timingDescriptor = timing
        Thread.detachNewThread { [weak self] in
            RAOPSession.answerTiming(timingDescriptor, answered: { self?.timingCount.add(1, ordering: .relaxed) }) {
                self?.running.load(ordering: .relaxed) ?? false
            }
        }

        let sdp = RAOP.sdp(sessionID: sessionNumber, local: local, remote: host, key: wrapped)
        _ = try exchange("ANNOUNCE", contentType: "application/sdp", body: Array(sdp.utf8), step: "알림")

        let transport = "RTP/AVP/UDP;unicast;interleaved=0-1;mode=record;control_port=\(controlPort);timing_port=\(timingPort)"
        let setup = try exchange("SETUP", headers: [("Transport", transport)], step: "설정")
        guard let ports = RAOP.ports(transport: setup.headers["transport"] ?? ""), let session = setup.headers["session"] else {
            throw AirPlayError.refused(step: "설정", status: setup.status)
        }
        sessionID = session.split(separator: ";").first.map(String.init) ?? session
        audioAddress = Self.address(host: host, port: ports.audio)
        controlAddress = Self.address(host: host, port: ports.control)
    }

    /// 소리를 보내기 시작한다고 알린다. `timestamp`는 처음 보낼 패킷의 프레임 번호.
    func record(timestamp: UInt32, volume: Float) throws {
        let reply = try exchange(
            "RECORD", headers: [("Range", "npt=0-"), ("RTP-Info", "seq=\(sequence);rtptime=\(timestamp)")], step: "시작")
        if let latency = UInt32(reply.headers["audio-latency"] ?? "") { latencyFrames = max(latencyFrames, latency) }
        setVolume(volume)
        Thread.detachNewThread { [weak self] in self?.controlLoop() }
    }

    /// 스피커 음량(dB). -30(가장 작게)부터 0(가장 크게)까지.
    func setVolume(_ decibels: Float) {
        let text = String(format: "volume: %.1f\r\n", min(max(decibels, -30), 0))
        _ = try? exchange("SET_PARAMETER", contentType: "text/parameters", body: Array(text.utf8), step: "음량")
    }

    // MARK: 소리 보내기 (보내는 스레드 하나에서만 부른다)

    func send(_ samples: UnsafePointer<Int16>, timestamp: UInt32, first: Bool) {
        var payload = RAOP.alacFrame(samples)
        if let key { payload = RAOP.encrypt(payload, key: key.key, iv: key.iv) }
        let packet = RAOP.audioPacket(sequence: sequence, timestamp: timestamp, ssrc: ssrc, first: first, payload: payload)
        backlogLock.withLock { backlog[Int(sequence) % Self.backlogSize] = (sequence, packet) }
        sequence &+= 1
        Self.send(audio, packet, to: audioAddress)
    }

    func sendSync(timestamp: UInt32, seconds: Double, first: Bool) {
        let packet = RAOP.syncPacket(timestamp: timestamp, latency: latencyFrames, ntp: RAOP.ntp(seconds: seconds), first: first)
        Self.send(control, packet, to: controlAddress)
    }

    func close() {
        guard running.exchange(false, ordering: .relaxed) else { return }
        if sessionID != nil { _ = try? exchange("TEARDOWN", step: "종료") }
        for socket in [rtsp, audio, control, timing] where socket >= 0 { Darwin.close(socket) }
    }

    // MARK: 뒤에서 도는 일

    private static func answerTiming(_ socket: Int32, answered: () -> Void, while running: () -> Bool) {
        while running() {
            guard let (request, from) = receive(socket),
                let reply = RAOP.timingReply(to: request, ntp: RAOP.ntp(seconds: clock()))
            else { continue }
            send(socket, reply, to: from)
            answered()
        }
    }

    /// 못 받은 패킷을 다시 보내 주고, 가끔 안부를 물어 연결이 살아 있는지 본다.
    private func controlLoop() {
        var lastHello = Date()
        while running.load(ordering: .relaxed) {
            if Date().timeIntervalSince(lastHello) > 20 {
                lastHello = Date()
                do { _ = try exchange("OPTIONS", url: "*", step: "확인") } catch {
                    if running.load(ordering: .relaxed) { failed.store(true, ordering: .relaxed) }
                }
            }
            guard let (packet, _) = Self.receive(control), let lost = RAOP.resendRequest(packet) else { continue }
            resendCount.add(Int(lost.count), ordering: .relaxed)
            for offset in 0..<min(lost.count, 128) {
                let wanted = lost.first &+ offset
                let kept = backlogLock.withLock { backlog[Int(wanted) % Self.backlogSize] }
                if let kept, kept.sequence == wanted { Self.send(control, RAOP.resendPacket(kept.packet), to: controlAddress) }
            }
        }
    }

    private func exchange(
        _ method: String, url other: String? = nil, headers: [(String, String)] = [], contentType: String? = nil,
        body: [UInt8] = [], step: String
    ) throws -> RAOP.Response {
        try rtspLock.withLock {
            cseq += 1
            let request = RAOP.request(
                method, url: other ?? url, sequence: cseq, headers: headers + commonHeaders, session: sessionID,
                contentType: contentType, body: body)
            guard request.withUnsafeBytes({ Darwin.send(rtsp, $0.baseAddress, $0.count, 0) }) == request.count else {
                throw AirPlayError.network("\(step) 요청을 보내지 못했습니다")
            }
            var received: [UInt8] = []
            var chunk = [UInt8](repeating: 0, count: 4096)
            while true {
                if let (response, _) = RAOP.parseResponse(received) {
                    guard response.status == 200 else { throw AirPlayError.refused(step: step, status: response.status) }
                    return response
                }
                let count = recv(rtsp, &chunk, chunk.count, 0)
                guard count > 0 else { throw AirPlayError.network("\(step) 응답이 없습니다") }
                received += chunk[0..<count]
            }
        }
    }

    // MARK: 소켓

    /// 이름으로 찾은 스피커의 실제 주소(IPv4)와 포트를 알아낸다.
    private static func resolve(_ endpoint: NWEndpoint) -> (String, UInt16)? {
        let parameters = NWParameters.tcp
        (parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options)?.version = .v4
        let connection = NWConnection(to: endpoint, using: parameters)
        let done = DispatchSemaphore(value: 0)
        final class Found: @unchecked Sendable { var value: (String, UInt16)? }
        let found = Found()
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                if case .hostPort(.ipv4(let address), let port)? = connection.currentPath?.remoteEndpoint {
                    found.value = (address.rawValue.map { String($0) }.joined(separator: "."), port.rawValue)
                }
                done.signal()
            case .failed, .cancelled: done.signal()
            default: break
            }
        }
        connection.start(queue: .global())
        _ = done.wait(timeout: .now() + 6)
        connection.cancel()
        return found.value
    }

    private static func address(host: String, port: UInt16) -> sockaddr_in {
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        inet_pton(AF_INET, host, &address.sin_addr)
        return address
    }

    private static func withSockaddr<T>(_ address: sockaddr_in, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T {
        var address = address
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
    }

    private static func setTimeout(_ socket: Int32, seconds: Int) {
        var time = timeval(tv_sec: seconds, tv_usec: 0)
        setsockopt(socket, SOL_SOCKET, SO_RCVTIMEO, &time, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(socket, SOL_SOCKET, SO_SNDTIMEO, &time, socklen_t(MemoryLayout<timeval>.size))
    }

    private static func tcpSocket(host: String, port: UInt16, name: String) throws -> Int32 {
        let socket = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard socket >= 0 else { throw AirPlayError.network("소켓을 만들 수 없습니다") }
        var on: Int32 = 1
        setsockopt(socket, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        setTimeout(socket, seconds: 6)
        guard withSockaddr(address(host: host, port: port), { Darwin.connect(socket, $0, $1) }) == 0 else {
            Darwin.close(socket)
            throw AirPlayError.unreachable(name)
        }
        return socket
    }

    /// 빈 포트에 UDP 소켓을 열고 그 포트 번호를 돌려준다.
    private static func udpSocket() throws -> (Int32, UInt16) {
        let socket = Darwin.socket(AF_INET, SOCK_DGRAM, 0)
        guard socket >= 0 else { throw AirPlayError.network("소켓을 만들 수 없습니다") }
        setTimeout(socket, seconds: 1)
        var bound = address(host: "0.0.0.0", port: 0)
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let ok = withSockaddr(bound) { Darwin.bind(socket, $0, $1) } == 0
            && withUnsafeMutablePointer(to: &bound) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(socket, $0, &length) }
            } == 0
        guard ok else {
            Darwin.close(socket)
            throw AirPlayError.network("포트를 열 수 없습니다")
        }
        return (socket, UInt16(bigEndian: bound.sin_port))
    }

    private static func localAddress(_ socket: Int32) -> String {
        var address = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(socket, $0, &length) }
        }
        var text = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        inet_ntop(AF_INET, &address.sin_addr, &text, socklen_t(INET_ADDRSTRLEN))
        return String(cString: text)
    }

    private static func send(_ socket: Int32, _ packet: [UInt8], to address: sockaddr_in) {
        _ = withSockaddr(address) { pointer, length in
            packet.withUnsafeBytes { sendto(socket, $0.baseAddress, $0.count, 0, pointer, length) }
        }
    }

    /// 1초까지 기다려 패킷 하나를 받는다.
    private static func receive(_ socket: Int32) -> ([UInt8], sockaddr_in)? {
        var buffer = [UInt8](repeating: 0, count: 2048)
        var from = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let count = withUnsafeMutablePointer(to: &from) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(socket, &buffer, buffer.count, 0, $0, &length) }
        }
        guard count > 0 else {
            if errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR { usleep(100_000) }  // 닫힌 소켓에서 헛돌지 않게
            return nil
        }
        return (Array(buffer[0..<count]), from)
    }
}
