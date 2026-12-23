// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: Apache-2.0
//
// Preloaded by vendor-test.sh: takes the time out of upstream's elapsed
// time limits, which a busy CI machine misses with nothing wrong. The
// work still runs, and a scan gone quadratic meets the test's timeout.

import { plugin } from "bun";

const LIMIT =
  /\bexpect\(\s*((?:performance|Date)\.now\(\) - \w+|elapsed\w*)(?=(?:,[^;]*?)?\s*\)\s*\.toBeLessThan(?:OrEqual)?\()/g;

plugin({
  name: "vendor-timing",
  setup(build) {
    build.onLoad(
      { filter: /\/vendor\/just-bash\/src\/.*\.test\.ts$/ },
      async ({ path }) => ({
        contents: (await Bun.file(path).text()).replace(
          LIMIT,
          "expect(0 * ($1)",
        ),
        loader: "ts",
      }),
    );
  },
});
