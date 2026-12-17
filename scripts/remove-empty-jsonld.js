'use strict';

// Butterfly 5.7.2 outputs an empty JSON-LD block on non-article pages.
// Keep populated WebSite and BlogPosting blocks intact.
hexo.extend.filter.register('after_render:html', function (html) {
  return html.replace(/<script type="application\/ld\+json">\s*<\/script>/g, '');
});
