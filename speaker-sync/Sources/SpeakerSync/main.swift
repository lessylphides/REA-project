import Foundation

if CommandLine.arguments.contains("--diagnose") {
    diagnose()
} else {
    SpeakerSyncApp.main()
}
