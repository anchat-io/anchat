require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'AnchatQuickLook'
  s.version        = package['version']
  s.summary        = 'Inline QuickLook document preview for AnChat'
  s.description    = 'Presents QLPreviewController for local document files (PDF, Office, images, text, etc.) as an inline preview.'
  s.authors        = package['authors'] || [package['author']]
  s.license        = package['license']
  s.homepage       = 'https://github.com/anchat-io/anchat'
  s.platforms      = { :ios => '15.1' }
  s.swift_version  = '5.4'
  s.source         = { :git => 'https://github.com/anchat-io/anchat.git', :tag => "v#{s.version}" }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = "**/*.{h,m,swift}"

  s.frameworks = ['QuickLook', 'UIKit']
end
