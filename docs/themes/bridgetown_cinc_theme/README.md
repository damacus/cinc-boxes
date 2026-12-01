# Cinc theme for Bridgetown

The theme provides Cinc's purple palette, typography, navigation, footer
and documentation layout. Its colours and header are based on [cinc.sh](https://cinc.sh/).
CSS and the existing Cinc mark are served with the site.

## Add it to another site

Use Ruby 3.3 or later and Bridgetown 2.2. Point your Gemfile at this theme
directory, or build the gem with `gem build bridgetown_cinc_theme.gemspec` and
distribute it through your usual gem source.

```ruby
gem "bridgetown_cinc_theme", path: "path/to/bridgetown_cinc_theme"
```

Add the initializer to `config/initializers.rb`:

```ruby
Bridgetown.configure do
  init :bridgetown_cinc_theme
end
```

Use `layout: cinc` in your page front matter. Set `title` and
`description` in `bridgetown.config.yml`. Add optional navigation in
`src/_data/cinc_theme.yml`:

```yaml
source_url: https://github.com/example/project
primary:
  - label: Guide
    url: /guide/
sidebar:
  - label: Guide
    url: /guide/
    section: guide
```

Set `section: guide` on the corresponding page to mark its sidebar link
current. Set `home: true` to use the homepage layout and provide your own
heading and content. Define any project-specific copy, images and
navigation in your site. The theme handles both root and prefixed URLs.
