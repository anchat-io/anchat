require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'VoiceFx'
  s.version        = package['version']
  s.summary        = 'Voice modulation (Anonymous / Distorted) for AnChat'
  s.description    = 'Native voice modulation: live recording with pitch shift + ring modulator, AAC/m4a output, real-time WebRTC audio processing.'
  s.authors        = package['authors'] || [package['author']]
  s.license        = package['license']
  s.homepage       = 'https://github.com/anchat-io/anchat'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.4'
  s.source         = { :git => 'https://github.com/anchat-io/anchat.git', :tag => "v#{s.version}" }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"

  s.frameworks = ['AVFoundation', 'AudioToolbox']
end
