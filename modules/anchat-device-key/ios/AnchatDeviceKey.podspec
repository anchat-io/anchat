require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AnchatDeviceKey'
  s.version        = package['version']
  s.summary        = 'The device key a session is bound to, held in the Secure Enclave'
  s.description    = 'A non-extractable P-256 key per account in the Secure Enclave: the device a gateway session is bound to (Orama device-bound sessions).'
  s.authors        = package['authors'] || [package['author']]
  s.license        = package['license']
  s.homepage       = 'https://github.com/anchat-io/anchat'
  s.platforms      = { :ios => '18.0' }
  s.swift_version  = '5.4'
  s.source         = { :git => 'https://github.com/anchat-io/anchat.git', :tag => "v#{s.version}" }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"

  s.frameworks = ['Security', 'DeviceCheck']
end
