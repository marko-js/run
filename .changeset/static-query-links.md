---
"@marko/run-adapter-static": patch
---

Crawl a link's path without its query, so a page linked as `/users/1?tab=posts` is written to the `users/1.html` a static host serves. A page linked only from one with a query, such as `/posts?page=2`, needs listing in `urls`.
