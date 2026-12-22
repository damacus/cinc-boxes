Bridgetown.configure do
  init :bridgetown_cinc_theme

  collections do
    adr do
      output true
      permalink "/adr/:name/"
    end
  end

  init :external_sources do
    contents do
      adr "../adr"
    end

    filters do
      adr ->(name, path) { File.directory?(path) || name.match?(/\A\d{4}-[a-z0-9-]+\.md\z/) }
    end
  end
end

Bridgetown::Hooks.register :adr, :post_read do |resource|
  resource.data.layout = "adr"
  resource.data.adr_number = resource.basename_without_ext.split("-", 2).first
  status = resource.data.status.to_s.strip
  if (supersession = /\Asuperseded\s+by\s+(.+)\z/i.match(status))
    resource.data.adr_status_note = "by #{supersession[1]}"
    status = "superseded"
  end
  status = status.downcase
  standard_statuses = %w[proposed accepted blocked rejected deprecated superseded]
  resource.data.adr_status = standard_statuses.include?(status) ? status : "unspecified"
  content = resource.content.sub(/^# (.+)\r?\n/) do
    resource.data.title = Regexp.last_match(1).strip
    ""
  end
  # Repository-relative ADR links become sibling pages under either site base path.
  resource.content = content.gsub(%r{\]\((\d{4}-[a-z0-9-]+)\.md(#[^\s)]+)?\)}) do
    "](../#{Regexp.last_match(1)}/#{Regexp.last_match(2)})"
  end
end

Bridgetown::Hooks.register :pages, :post_read do |resource|
  # Keep these destinations usable in the repository's Markdown viewer too.
  prefix = resource.site.base_path(strip_slash_only: true)
  resource.content = resource.content.gsub(%r{\]\(\.\./\.\./adr/(?:(\d{4}-[a-z0-9-]+)\.md(#[^\s)]+)?)?\)}) do
    record = Regexp.last_match(1)
    suffix = record ? "#{record}/#{Regexp.last_match(2)}" : ""
    "](#{prefix}/adr/#{suffix})"
  end
end

Bridgetown::Hooks.register :site, :pre_render do |site|
  site.data["cinc_theme"]["version"] = ENV.fetch("DOCS_VERSION", "the development branch")
end
