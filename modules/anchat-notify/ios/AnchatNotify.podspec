require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AnchatNotify'
  s.version        = package['version']
  s.summary        = 'The notification directory: the names a content-free push is composed from'
  s.description    = 'Per-account display names sealed with AES-GCM under a shared-keychain key, in the App Group container, readable by the Notification Service Extension.'
  s.authors        = package['authors'] || [package['author']]
  s.license        = package['license']
  s.homepage       = 'https://github.com/anchat-io/anchat'
  s.platforms      = { :ios => '18.0' }
  s.swift_version  = '5.4'
  s.source         = { :git => 'https://github.com/anchat-io/anchat.git', :tag => "v#{s.version}" }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"

  s.frameworks = ['Security']
end
