// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "SpeakerSync",
    platforms: [.macOS(.v15)],
    targets: [
        .target(name: "SyncCore", swiftSettings: [.swiftLanguageMode(.v5)]),
        .executableTarget(name: "SpeakerSync", dependencies: ["SyncCore"], swiftSettings: [.swiftLanguageMode(.v5)]),
        .testTarget(name: "SyncCoreTests", dependencies: ["SyncCore"], swiftSettings: [.swiftLanguageMode(.v5)]),
    ]
)
