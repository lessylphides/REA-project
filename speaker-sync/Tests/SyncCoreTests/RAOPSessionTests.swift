import Network
import XCTest
@testable import SyncCore

/// 이 컴퓨터 안에서 에어플레이 스피커 흉내를 내는 가짜 스피커. 받은 것을 모두 적어 둔다.
final class FakeSpeaker: @unchecked Sendable {
    struct Request {
        let method: String
        let headers: [String: String]
        let body: [UInt8]
    }

    let port: UInt16
    private let listener: Int32
    private let audio: Int32, control: Int32, timing: Int32
    private let audioPort: UInt16, controlPort: UInt16
    private let lock = NSLock()
    private var requests: [Request] = []
    private var stopped = false

    init() throws {
        (listener, port) = try Self.open(SOCK_STREAM)
        guard listen(listener, 4) == 0 else { throw POSIXError(.EADDRINUSE) }
        (audio, audioPort) = try Self.open(SOCK_DGRAM)
        (control, controlPort) = try Self.open(SOCK_DGRAM)
        (timing, _) = try Self.open(SOCK_DGRAM)
        Thread.detachNewThread { [self] in serve() }
    }

    func stop() {
        lock.withLock { stopped = true }
        for socket in [listener, audio, control, timing] { close(socket) }
    }

    var received: [Request] { lock.withLock { requests } }
    func request(_ method: String) -> Request? { received.first { $0.method == method } }

    /// UDP 패킷 하나를 2초까지 기다려 받는다.
    func audioPacket() -> [UInt8]? { Self.receive(audio) }
    func controlPacket() -> [UInt8]? { Self.receive(control) }

    /// 진짜 스피커처럼 보내는 쪽에 시계를 물어보고 답을 받는다.
    func askTime(port: UInt16, request: [UInt8]) -> [UInt8]? {
        var address = Self.loopback(port)
        _ = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                sendto(timing, request, request.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return Self.receive(timing)
    }

    private func serve() {
        while !lock.withLock({ stopped }) {
            let client = accept(listener, nil, nil)
            guard client >= 0 else { continue }
            var pending: [UInt8] = []
            var chunk = [UInt8](repeating: 0, count: 4096)
            while true {
                // 요청도 응답과 머리말 형식이 같아서 같은 해석기를 쓴다.
                while let (parsed, used) = RAOP.parseResponse(pending) {
                    let method = String(decoding: pending.prefix { $0 != 32 }, as: UTF8.self)
                    pending.removeFirst(used)
                    lock.withLock { requests.append(Request(method: method, headers: parsed.headers, body: parsed.body)) }
                    var reply = "RTSP/1.0 200 OK\r\nCSeq: \(parsed.headers["cseq"] ?? "")\r\n"
                    if method == "SETUP" {
                        reply += "Session: CAFE;timeout=60\r\n"
                        reply += "Transport: RTP/AVP/UDP;unicast;mode=record;server_port=\(audioPort);control_port=\(controlPort);timing_port=0\r\n"
                    }
                    if method == "RECORD" { reply += "Audio-Latency: 55000\r\n" }
                    reply += "\r\n"
                    _ = send(client, reply, reply.utf8.count, 0)
                }
                let count = recv(client, &chunk, chunk.count, 0)
                guard count > 0 else { break }
                pending += chunk[0..<count]
            }
            close(client)
        }
    }

    private static func loopback(_ port: UInt16) -> sockaddr_in {
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = UInt32(0x7F00_0001).bigEndian
        return address
    }

    private static func open(_ type: Int32) throws -> (Int32, UInt16) {
        let descriptor = socket(AF_INET, type, 0)
        var time = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(descriptor, SOL_SOCKET, SO_RCVTIMEO, &time, socklen_t(MemoryLayout<timeval>.size))
        var address = loopback(0)
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let ok = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(descriptor, $0, length) == 0 && getsockname(descriptor, $0, &length) == 0
            }
        }
        guard descriptor >= 0, ok else { throw POSIXError(.EADDRINUSE) }
        return (descriptor, UInt16(bigEndian: address.sin_port))
    }

    private static func receive(_ socket: Int32) -> [UInt8]? {
        var buffer = [UInt8](repeating: 0, count: 2048)
        let count = recv(socket, &buffer, buffer.count, 0)
        return count > 0 ? Array(buffer[0..<count]) : nil
    }
}

final class RAOPSessionTests: XCTestCase {
    func device(_ speaker: FakeSpeaker, txt: [String: String]) -> AirPlayDevice {
        AirPlayDevice(
            serviceName: "AABBCCDDEEFF@가짜 스피커", txt: txt,
            endpoint: .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: speaker.port)!))
    }

    func testWholeConversationWithASpeaker() throws {
        let speaker = try FakeSpeaker()
        defer { speaker.stop() }
        let session = try RAOPSession(device: device(speaker, txt: ["et": "0,4"]), latencySeconds: 1)

        // 연결: 인증 인사 → 알림 → 설정
        XCTAssertEqual(speaker.received.map(\.method), ["POST", "ANNOUNCE", "SETUP"])
        XCTAssertEqual(speaker.request("POST")?.body.count, 33)
        let announce = try XCTUnwrap(speaker.request("ANNOUNCE"))
        let sdp = String(decoding: announce.body, as: UTF8.self)
        XCTAssertTrue(sdp.contains("c=IN IP4 127.0.0.1\r\n"), sdp)
        XCTAssertTrue(sdp.contains("o=iTunes ") && sdp.contains(" 0 IN IP4 127.0.0.1\r\n"), sdp)
        XCTAssertFalse(sdp.contains("rsaaeskey"))
        XCTAssertNotNil(announce.headers["client-instance"])
        let transport = try XCTUnwrap(speaker.request("SETUP")?.headers["transport"])
        let timingPort = try XCTUnwrap(
            transport.split(separator: ";").first { $0.hasPrefix("timing_port=") }.flatMap { UInt16($0.dropFirst(12)) })

        // 시계 맞추기: 연결하자마자 물어봐도 답이 온다.
        var question = [UInt8](repeating: 0, count: 32)
        question[0] = 0x80
        question[1] = 0xD2
        question[31] = 0x42
        let answer = try XCTUnwrap(speaker.askTime(port: timingPort, request: question))
        XCTAssertEqual(answer.count, 32)
        XCTAssertEqual(answer[1], 0xD3)
        XCTAssertEqual(answer[15], 0x42)
        XCTAssertNotEqual(Array(answer[16..<24]), [UInt8](repeating: 0, count: 8))

        // 재생 시작과 음량
        try session.record(timestamp: 123_456, volume: -12)
        let record = try XCTUnwrap(speaker.request("RECORD"))
        XCTAssertEqual(record.headers["session"], "CAFE")
        XCTAssertTrue(record.headers["rtp-info"]?.hasSuffix(";rtptime=123456") == true)
        XCTAssertEqual(session.latencyFrames, 55000)  // 스피커가 더 큰 지연을 요구하면 따른다
        XCTAssertEqual(speaker.request("SET_PARAMETER").map { String(decoding: $0.body, as: UTF8.self) }, "volume: -12.0\r\n")

        // 소리와 시간 알림
        let samples = (0..<(RAOP.framesPerPacket * 2)).map { Int16(truncatingIfNeeded: $0 * 37) }
        session.sendSync(timestamp: 123_456, seconds: 10, first: true)
        session.send(samples, timestamp: 123_456, first: true)
        session.send(samples, timestamp: 123_456 + 352, first: false)
        let sync = try XCTUnwrap(speaker.controlPacket())
        XCTAssertEqual(sync, RAOP.syncPacket(timestamp: 123_456, latency: 55000, ntp: 10 << 32, first: true))
        let first = try XCTUnwrap(speaker.audioPacket()), second = try XCTUnwrap(speaker.audioPacket())
        XCTAssertEqual(first.count, 12 + 1411)
        XCTAssertEqual(Array(first[0..<2]), [0x80, 0xE0])
        XCTAssertEqual(Array(first[4..<8]), [0x00, 0x01, 0xE2, 0x40])
        XCTAssertEqual(Array(first[12...]), RAOP.alacFrame(samples))
        XCTAssertEqual(second[1], 0x60)
        let sequence = { (packet: [UInt8]) in UInt16(packet[2]) << 8 | UInt16(packet[3]) }
        XCTAssertEqual(sequence(second), sequence(first) &+ 1)
        XCTAssertTrue(record.headers["rtp-info"]?.hasPrefix("seq=\(sequence(first));") == true)

        session.close()
        XCTAssertEqual(speaker.received.last?.method, "TEARDOWN")
        XCTAssertFalse(session.hasFailed)
    }

    func testEncryptsForSpeakersThatRequireIt() throws {
        let speaker = try FakeSpeaker()
        defer { speaker.stop() }
        let session = try RAOPSession(device: device(speaker, txt: ["et": "1"]), latencySeconds: 1)
        defer { session.close() }
        XCTAssertEqual(speaker.received.map(\.method), ["ANNOUNCE", "SETUP"])
        let sdp = String(decoding: try XCTUnwrap(speaker.request("ANNOUNCE")).body, as: UTF8.self)
        XCTAssertTrue(sdp.contains("a=rsaaeskey:") && sdp.contains("a=aesiv:"), sdp)
        try session.record(timestamp: 0, volume: -20)
        let samples = [Int16](repeating: 1000, count: RAOP.framesPerPacket * 2)
        session.send(samples, timestamp: 0, first: true)
        let packet = try XCTUnwrap(speaker.audioPacket())
        let plain = RAOP.alacFrame(samples)
        XCTAssertEqual(packet.count, 12 + plain.count)
        XCTAssertNotEqual(Array(packet[12..<28]), Array(plain[0..<16]))
        XCTAssertEqual(Array(packet.suffix(3)), Array(plain.suffix(3)))  // 16바이트에 못 미치는 끝은 그대로
    }

    func testRefusesPasswordProtectedSpeakersAndReportsUnreachableOnes() throws {
        let speaker = try FakeSpeaker()
        XCTAssertThrowsError(try RAOPSession(device: device(speaker, txt: ["pw": "true"]), latencySeconds: 1)) {
            XCTAssertEqual($0 as? AirPlayError, .passwordProtected)
        }
        let gone = device(speaker, txt: [:])
        speaker.stop()
        XCTAssertThrowsError(try RAOPSession(device: gone, latencySeconds: 1)) {
            XCTAssertEqual($0 as? AirPlayError, .unreachable("가짜 스피커"))
        }
    }
}
