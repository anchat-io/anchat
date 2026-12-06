require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AnchatBackgroundTask'
  s.version        = package['version']
  s.summary        = 'Finish started work when AnChat leaves the screen'
  s.description    = 'Wraps UIApplication.beginBackgroundTask so writes already on their way (the outbox) can land before iOS suspends the app.'
  s.authors        = package['authors'] || [package['author']]
  s.license        = package['license']
  s.homepage       = 'https://github.com/anchat-io/anchat'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.4'
  s.source         = { :git => 'https://github.com/anchat-io/anchat.git', :tag => "v#{s.version}" }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"

  s.frameworks = ['UIKit']
end
