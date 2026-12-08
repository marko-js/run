# Loading

```html
<button>
  Clicks: 0
</button>
<script
  async=""
  crossorigin=""
  src="/assets/_page-[hash].js"
  type="module"
/>
<h1>
  Home
</h1>
<a
  href="/about"
>
  About
</a>
```

# Step 0
page

```diff
-  Clicks: 0
+  Clicks: 1

```

# Step 1
ctx=>follow(ctx,"/about")

```diff
-<script
  async=""
  crossorigin=""
  src="/assets/_page-[hash].js"
  type="module"
/>
-  Home
+  About /about
-  href="/about"
+  href="/"
-  About
+  Home

```

# Step 2
page

```diff
-  Clicks: 1
+  Clicks: 2

```

# Step 3
ctx=>follow(ctx,"/")

```diff
-  About /about
+  Home
-  href="/"
+  href="/about"
-  Home
+  About

```

