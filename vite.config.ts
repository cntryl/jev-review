import { defineConfig } from "vite-plus";

export default defineConfig({
  check: {
    fmt: true,
    lint: true,
  },
  fmt: {
    options: {
      semi: true,
      singleQuote: false,
    },
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  pack: {
    clean: true,
    dts: false,
    entry: ["src/cli.ts"],
    format: ["esm"],
    outDir: "dist",
    platform: "node",
    publint: true,
    sourcemap: true,
    target: "node22",
    treeshake: true,
    unused: true,
  },
  test: {
    benchmark: {
      include: ["bench/**/*.bench.ts"],
    },
    include: ["src/**/*.test.ts"],
  },
});
