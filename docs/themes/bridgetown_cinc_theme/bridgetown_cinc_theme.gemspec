Gem::Specification.new do |spec|
  spec.name = "bridgetown_cinc_theme"
  spec.version = "0.1.0"
  spec.summary = "Shared Cinc layouts, typography and styles for Bridgetown"
  spec.authors = ["Cinc Boxes contributors"]
  spec.homepage = "https://github.com/damacus/cinc-boxes/tree/main/docs/themes/bridgetown_cinc_theme"
  spec.license = "Apache-2.0"
  spec.required_ruby_version = ">= 3.3"
  spec.files = Dir["lib/**/*.rb", "src/**/*", "README.md", "LICENSE"].select { |path| File.file?(path) }
  spec.add_dependency "bridgetown", "~> 2.2"
end
