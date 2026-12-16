# Loading

```html
<button>
  0
</button>
<script>
  ((runtimeId) =&gt; (self[runtimeId] ||= (
  renderId,
  prefix = runtimeId + renderId,
  prefixLen = prefix.length,
  lookup = {},
  visits = [],
  doc = document,
  walker = doc.createTreeWalker(
    doc,
    129 /* NodeFilter.SHOW_COMMENT | NodeFilter.SHOW_ELEMENT */,
  ),
) =&gt;
  doc = (self[runtimeId][renderId] = {
    i: prefix,
    d: doc,
    l: lookup,
    v: visits,
    x() {},
    w(node, op, id) {
      while ((node = walker.nextNode())) {
        // Only reorder markers ("#", "!") are ever looked up, so only they are
        // kept: the lookup lives as long as the page, and every node marker
        // would otherwise stay referenced in it after resume consumed it.
        doc.x(
          (op =
            (op = node.data) &&
            !op.indexOf(prefix) &&
            ((id = op.slice(prefixLen + 1)),
            (op = op[prefixLen]) &gt; "#" || (lookup[id] = node),
            op)),
          id,
          node,
        );

        if (op &gt; "#") {
          visits.push(node);
        }
      }
    },
  })
, self[runtimeId]))("M")("s");M.s.r=[_=&gt;[0,{params:{},url:new URL("http://localhost:9999/")},{count:0}],"packages/run/src/__tests__/fixtures/external-import/src/routes/+page.marko_0 1"];M.s.w()
</script>
```

# Step 0
page

```diff
-  0
+  1

```

