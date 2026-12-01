# frozen_string_literal: true

require "digest"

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

Bridgetown::Hooks.register :site, :pre_render, reloadable: false do |site|
  stylesheet = File.join(BridgetownCincTheme::SOURCE, "assets/cinc/theme.css")
  site.data["cinc_theme_css_digest"] = Digest::SHA256.file(stylesheet).hexdigest
end
