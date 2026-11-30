# frozen_string_literal: true

module BridgetownCincTheme
  SOURCE = File.expand_path("../src", __dir__)
end

Bridgetown.initializer :bridgetown_cinc_theme do |config|
  config.source_manifest(
    origin: BridgetownCincTheme,
    layouts: File.join(BridgetownCincTheme::SOURCE, "_layouts"),
    contents: { pages: BridgetownCincTheme::SOURCE }
  )
  config.additional_watch_paths << BridgetownCincTheme::SOURCE
end
