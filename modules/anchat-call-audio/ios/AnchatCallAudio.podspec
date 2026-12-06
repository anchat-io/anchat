require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AnchatCallAudio'
  s.version        = package['version']
  s.summary        = 'The one owner of the iOS audio session during a call'
  s.description    = 'Configures the AVAudioSession once for a call (WebRTC manual audio, CallKit activation), owns the speaker/earpiece route, reports route changes and plays the outgoing ringback.'
  s.authors        = package['authors'] || [package['author']]
  s.license        = package['license']
  s.homepage       = 'https://github.com/anchat-io/anchat'
  s.platforms      = { :ios => '18.0' }
  s.swift_version  = '5.4'
  s.source         = { :git => 'https://github.com/anchat-io/anchat.git', :tag => "v#{s.version}" }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  # The pod react-native-webrtc depends on (its podspec: 'JitsiWebRTC', '~> 124.0.0'):
  # the RTCAudioSession this module drives is the one WebRTC itself uses.
  s.dependency 'JitsiWebRTC', '~> 124.0.0'

  s.source_files = "*.{h,m,swift}"
  # The ringback is played natively, so it ships with the module, not through Metro.
  s.resource_bundles = { 'AnchatCallAudio' => ['Resources/*.wav'] }

  s.frameworks = ['AVFoundation']
end
