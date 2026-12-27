import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import { renderToStaticMarkup } from "react-dom/server";
import { adminTranslations } from "../components/LanguageProvider.tsx";
import { holdDecisionFocus } from "../lib/decision-focus.ts";
import {
  loadLifecycleReview,
  submitLifecycleReview,
} from "../lib/edition-lifecycle-review-client.ts";
const require = createRequire(import.meta.url);
const HOME = "https://pause-fixture.example/";
function snapshot() {
  const proposal = {
    festivalSlug: "pause-fixture",
    editionYear: 2027,
    lifecycle: "hiatus",
    announcedReturnYear: 2028,
    alternativeEvent: "under_consideration",
    sourceUrl: HOME,
    observedAt: new Date().toISOString(),
    excerpt: "The festival pauses for one edition.",
  };
  return {
    id: "snapshot/test",
    contentHash: "a".repeat(64),
    reviewState: "pending",
    eligibleForReview: true,
    proposal,
  };
}
function reply(body, status = 200) {
  return Response.json(body, { status });
}
const source = await readFile(
  new URL("../components/LifecycleReviewQueue.tsx", import.meta.url),
  "utf8",
);
const { code } = await transform(source, {
  loader: "tsx",
  jsx: "automatic",
  format: "cjs",
  target: "es2022",
});
function harness(fetcher, locale = "en") {
  const slots = [];
  let cursor = 0;
  const deps = {
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = initial;
        return [
          slots[i],
          (v) => {
            slots[i] = v;
          },
        ];
      },
      useRef(initial) {
        const i = cursor++;
        return (slots[i] ??= { current: initial });
      },
      useEffect() {},
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "../lib/decision-focus": { holdDecisionFocus },
    "../lib/edition-lifecycle-review-client": {
      loadLifecycleReview: (id, signal) => loadLifecycleReview(id, signal, fetcher),
      submitLifecycleReview: (s, d, signal) => submitLifecycleReview(s, d, signal, fetcher),
    },
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      assert.ok(Object.hasOwn(deps, id), id);
      return deps[id];
    },
    module,
    module.exports,
  );
  const render = () => {
    cursor = 0;
    return module.exports.LifecycleReviewQueue({
      editionId: "edition/test",
      year: 2027,
      festivalSlug: "pause-fixture",
      sourceUrl: HOME,
      locale,
    });
  };
  const buttons = (tree) => {
    if (!tree || typeof tree !== "object") return [];
    if (Array.isArray(tree)) return tree.flatMap(buttons);
    return [...(tree.type === "button" ? [tree] : []), ...buttons(tree.props?.children)];
  };
  return { render, buttons };
}
for (const locale of ["en", "de", "ru"])
  test(`actual queue loads revision/evidence, then approves and rereads in ${locale}`, async () => {
    const value = snapshot();
    const calls = [];
    const h = harness(async (url, options) => {
      calls.push({ url, options });
      if (options.method === "POST") {
        value.reviewState = "approved";
        value.eligibleForReview = false;
        return reply({ snapshotId: value.id, decision: "approve" });
      }
      return reply(value);
    }, locale);
    await h.buttons(h.render())[0].props.onClick();
    const loaded = h.render();
    const html = renderToStaticMarkup(loaded);
    assert.match(html, /2027/);
    assert.match(html, /2028/);
    assert.match(html, /pause-fixture.example/);
    assert.match(html, /aaaaaaaa/);
    assert.equal(h.buttons(loaded).length, 3);
    await h.buttons(loaded)[2].props.onClick();
    assert.equal(h.buttons(h.render()).length, 1);
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      decision: "approve",
      expectedContentHash: value.contentHash,
    });
    assert.match(calls[0].url, /edition%2Ftest$/);
    assert.match(calls[1].url, /snapshot%2Ftest$/);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].options.cache, "no-store");
  });
test(
  "actual queue clears stale actions on conflict, malformed data, " +
    "denied reviewer or unconfirmed decision",
  async () => {
    for (const failure of [
      reply({ error: "Conflict" }, 409),
      reply({ error: "Forbidden" }, 403),
      reply({ snapshotId: "other", decision: "approve" }),
      new Response("<html>challenge</html>"),
    ]) {
      const value = snapshot();
      let count = 0;
      const h = harness(async () => (++count === 1 ? reply(value) : failure));
      await h.buttons(h.render())[0].props.onClick();
      await h.buttons(h.render())[2].props.onClick();
      assert.equal(h.buttons(h.render()).length, 1);
      assert.match(renderToStaticMarkup(h.render()), /Could not confirm/);
      assert.doesNotMatch(renderToStaticMarkup(h.render()), /aaaaaaaa/);
    }
  },
);
test("actual queue rejects foreign edition, corrupt schema and expired proposals for decisions", async () => {
  for (const change of [
    (s) => {
      s.proposal.editionYear = 2026;
    },
    (s) => {
      s.contentHash = "bad";
    },
    (s) => {
      s.proposal.sourceUrl = "https://foreign.invalid/";
    },
  ]) {
    const value = snapshot();
    change(value);
    const h = harness(async () => reply(value));
    await h.buttons(h.render())[0].props.onClick();
    assert.equal(h.buttons(h.render()).length, 1);
    assert.match(renderToStaticMarkup(h.render()), /Could not confirm/);
  }
  const value = snapshot();
  value.proposal.observedAt = new Date(Date.now() - 86_500_000).toISOString();
  const h = harness(async () => reply(value));
  await h.buttons(h.render())[0].props.onClick();
  assert.ok(
    h
      .buttons(h.render())
      .slice(1)
      .every((b) => b.props.disabled),
  );
});
test(
  "missing proposal is distinct from failed response, and duplicate " +
    "in-flight clicks do not double decide",
  async () => {
    const empty = harness(async () => reply({ error: "Other text", code: "no_proposal" }, 404));
    await empty.buttons(empty.render())[0].props.onClick();
    assert.match(renderToStaticMarkup(empty.render()), /No proposal collected/);
    let resolve;
    let calls = 0;
    const h = harness(async () => {
      calls++;
      return new Promise((r) => {
        resolve = r;
      });
    });
    const button = h.buttons(h.render())[0];
    const first = button.props.onClick();
    await button.props.onClick();
    assert.equal(calls, 1);
    resolve(reply(snapshot()));
    await first;
  },
);

test(
  "server ineligibility cannot be overridden by fresh client time; " +
    "non-pending states cannot offer actions",
  async () => {
    for (const state of ["pending", "approved", "rejected"]) {
      const value = snapshot();
      value.eligibleForReview = false;
      value.reviewState = state;
      const h = harness(async () => reply(value));
      await h.buttons(h.render())[0].props.onClick();
      if (state === "pending")
        assert.ok(
          h
            .buttons(h.render())
            .slice(1)
            .every((b) => b.props.disabled),
        );
      else assert.equal(h.buttons(h.render()).length, 1);
      await assert.rejects(
        submitLifecycleReview(value, "approve", new AbortController().signal, () =>
          assert.fail("must not submit"),
        ),
      );
    }
  },
);
test("revision that expires after rendering cannot be submitted, uncertain success reread clears actions", async () => {
  const value = snapshot();
  let calls = 0;
  const h = harness(async (_url, options) => {
    calls++;
    if (calls === 1) return reply(value);
    if (options.method === "POST") return reply({ snapshotId: value.id, decision: "approve" });
    return reply({ error: "Forbidden" }, 403);
  });
  await h.buttons(h.render())[0].props.onClick();
  await h.buttons(h.render())[2].props.onClick();
  assert.equal(h.buttons(h.render()).length, 1);
  assert.match(renderToStaticMarkup(h.render()), /Could not confirm/);
  value.proposal.observedAt = new Date(Date.now() - 86_500_000).toISOString();
  await assert.rejects(
    submitLifecycleReview(value, "approve", new AbortController().signal, () =>
      assert.fail("expired must not submit"),
    ),
  );
});
test(
  "schema rejects incompatible lifecycle assertions and missing " +
    "eligibility, no unavailable-to-empty fallback",
  async () => {
    for (const change of [
      (v) => {
        delete v.eligibleForReview;
      },
      (v) => {
        v.proposal.lifecycle = "sold_out";
      },
      (v) => {
        v.proposal.announcedReturnYear = 2027;
      },
      (v) => {
        v.reviewState = "approved";
      },
    ]) {
      const value = snapshot();
      change(value);
      const h = harness(async () => reply(value));
      await h.buttons(h.render())[0].props.onClick();
      assert.match(renderToStaticMarkup(h.render()), /Could not confirm/);
      assert.equal(h.buttons(h.render()).length, 1);
    }
    await assert.rejects(
      loadLifecycleReview("edition/test", new AbortController().signal, async () =>
        reply({ error: "No lifecycle proposal" }, 404),
      ),
    );
  },
);

test("reject uses exact revision and rereads; two same-frame decisions submit once", async () => {
  const value = snapshot();
  let release;
  let posts = 0;
  const h = harness(async (_url, options) => {
    if (options.method === "POST") {
      posts++;
      assert.deepEqual(JSON.parse(options.body), {
        decision: "reject",
        expectedContentHash: value.contentHash,
      });
      await new Promise((r) => {
        release = r;
      });
      value.reviewState = "rejected";
      value.eligibleForReview = false;
      return reply({ snapshotId: value.id, decision: "reject" });
    }
    return reply(value);
  });
  await h.buttons(h.render())[0].props.onClick();
  const reject = h.buttons(h.render())[1];
  const first = reject.props.onClick();
  await reject.props.onClick();
  assert.equal(posts, 1);
  release();
  await first;
  assert.equal(h.buttons(h.render()).length, 1);
  assert.match(renderToStaticMarkup(h.render()), /Rejected/);
});

async function loadAdminConsole(hooks, refresh, fetcher, ta = (key) => key) {
  const source = await readFile(new URL("../components/AdminConsole.tsx", import.meta.url), "utf8");
  const { code } = await transform(source, {
    loader: "tsx",
    jsx: "automatic",
    format: "cjs",
    target: "es2022",
  });
  const module = { exports: {} };
  const deps = {
    react: {
      useMemo: (fn) => fn(),
      useOptimistic: (value) => [value, () => {}],
      useRef: () => ({ current: null }),
      startTransition: (run) => run(),
      ...hooks,
    },
    "next/navigation": { useRouter: () => ({ refresh }) },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "./LanguageProvider": {
      useLanguage: () => ({ language: "ru", ta }),
    },
    "./LanguagePicker": { LanguagePicker: () => null },
    "./AdminQueuePager": { AdminQueuePager: () => null },
    "./LifecycleReviewQueue": {
      LifecycleReviewQueue: (props) =>
        require("react").createElement("div", {
          "data-edition": props.editionId,
          "data-year": props.year,
          lang: props.locale,
        }),
    },
  };
  new Function("require", "module", "exports", "fetch", code)(
    (id) => {
      if (Object.hasOwn(deps, id)) return deps[id];
      return require(id.startsWith("./") ? "../components/" + id.slice(2) : id);
    },
    module,
    module.exports,
    fetcher,
  );
  return module.exports.AdminConsole;
}

function queueProps(pendingChanges) {
  return {
    queueQuery: { view: "pending", changes: 0, submissions: 0 },
    queues: {
      changes: { start: 0, total: pendingChanges, pending: pendingChanges },
      submissions: { start: 0, total: 0, pending: 0 },
    },
  };
}

test("admin review section actually mounts canonical server-provided lifecycle targets", async () => {
  const render = await loadAdminConsole({ useState: (v) => [v, () => {}], useEffect() {} });
  const html = renderToStaticMarkup(
    render({
      ...queueProps(0),
      festivals: [],
      artists: [],
      initialChanges: [],
      parserRuns: [],
      auditEntries: [],
      submissions: [],
      lifecycleTargets: [
        {
          id: "canonical-test-edition",
          year: 2027,
          festival: { slug: "pause-fixture", officialUrl: HOME },
        },
      ],
    }),
  );
  assert.match(html, /data-edition="canonical-test-edition" data-year="2027" lang="ru"/);
});

function elements(node, tag) {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item) => elements(item, tag));
  return [...(node.type === tag ? [node.props] : []), ...elements(node.props?.children, tag)];
}

function statefulHooks() {
  const slots = [];
  let cursor = 0;
  return {
    restart() {
      cursor = 0;
    },
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = value;
      return [
        slots[i],
        (v) => {
          slots[i] = typeof v === "function" ? v(slots[i]) : v;
        },
      ];
    },
  };
}

for (const [language, copy] of Object.entries(adminTranslations))
  test("a draft with invalid values shows its own text in " + language, async () => {
    const answers = [reply({ revision: 0 }), reply({ code: "invalid_values" }, 422)];
    const state = statefulHooks();
    const render = await loadAdminConsole(
      { ...state, useEffect() {} },
      undefined,
      async () => answers.shift(),
      (key) => copy[key],
    );
    const view = () => {
      state.restart();
      return render({
        ...queueProps(0),
        festivals: [{ name: "Example", slug: "example", editionYear: 2027, headliners: [] }],
        artists: [],
        initialChanges: [],
        parserRuns: [],
        auditEntries: [],
        submissions: [],
      });
    };
    const click = (label) =>
      elements(view(), "button")
        .find((button) => [button.children].flat().includes(label))
        .onClick();
    click(copy.assets);
    elements(view(), "input")
      .find((input) => input.type === "url")
      .onChange({ target: { value: "https://example.test/playlist" } });
    await click(copy.savePlaylist);
    assert.deepEqual(answers, []);
    const notice = elements(view(), "div").find((element) => element.className === "adminNotice");
    assert.equal(notice.children[0], copy.invalidRequest);
  });

test("only a change with an alert offers the correction mark, which goes with the approval", async () => {
  const sent = [];
  const state = statefulHooks();
  const render = await loadAdminConsole(
    { ...state, useEffect() {} },
    undefined,
    async (url, { body }) => {
      sent.push([url, JSON.parse(body)]);
      return reply({ status: "APPROVED" });
    },
  );
  const view = (tag) => {
    state.restart();
    const props = { festivals: [], artists: [], parserRuns: [], auditEntries: [], submissions: [] };
    const initialChanges = ["city", "headliners", "endDate"].map((field) => ({
      id: field,
      field,
      status: "pending",
    }));
    return elements(render({ ...queueProps(3), ...props, initialChanges }), tag);
  };
  const marks = view("input");
  assert.equal(marks.length, 2);
  marks[0].onChange({ target: { checked: true } });
  assert.deepEqual(
    view("input").map(({ checked }) => checked),
    [true, false],
  );
  for (let waiting = 3; waiting; waiting--)
    await view("button")
      .find(({ children }) => children === "approve")
      .onClick();
  assert.deepEqual(sent, [
    ["/api/admin/changes/city", { decision: "approve" }],
    ["/api/admin/changes/headliners", { decision: "approve", correction: true }],
    ["/api/admin/changes/endDate", { decision: "approve" }],
  ]);
});

for (const [status, code, message] of [
  ["SUCCEEDED", 201, "refreshResult"],
  ["PARTIAL", 201, "refreshWarning"],
  ["DENIED", 403, "accessDenied"],
  ["DEFERRED", 409, "refreshFailed"],
  ["FAILED", 502, "refreshFailed"],
])
  test("admin refresh keeps the expanded log tied to the same run after " + status, async () => {
    let mount;
    const run = (id) => ({
      id,
      festival: "example",
      source: "adapter",
      lastRun: "2027-01-01",
      log: { candidateId: id },
    });
    const props = {
      ...queueProps(1),
      festivals: [{ name: "Example", slug: "example", editionYear: 2027, headliners: [] }],
      artists: [],
      initialChanges: [{ id: "old", status: "pending" }],
      parserRuns: [run("previous")],
      auditEntries: [],
      submissions: [],
    };
    const calls = [];
    let refreshes = 0;
    const state = statefulHooks();
    const render = await loadAdminConsole(
      {
        ...state,
        useEffect(effect) {
          mount = effect;
        },
      },
      () => {
        refreshes++;
        props.parserRuns = [run("latest"), ...props.parserRuns];
        props.initialChanges = [{ id: "new", status: "pending" }, ...props.initialChanges];
      },
      async (url, options) => {
        if (url === "/api/auth/me") return reply({ user: { role: "ADMIN" } });
        if (url === "/api/admin/changes/old") return reply({ status: "APPROVED" });
        calls.push([url, options.method]);
        return reply({ status }, code);
      },
    );
    function view() {
      state.restart();
      return render(props);
    }
    const buttons = () => elements(view(), "button");
    const click = (label) =>
      buttons()
        .find((b) => [b.children].flat().includes(label))
        .onClick();
    view();
    mount();
    await new Promise((resolve) => setImmediate(resolve));
    await click("approve");
    click("diagnostics");
    click("viewLog");
    const original = elements(view(), "pre")[0].id;
    click("content");
    await click("refreshFestivalAction");
    assert.deepEqual(calls, [["/api/admin/refresh/example?year=2027", "POST"]]);
    const denied = status === "DENIED";
    assert.equal(refreshes, denied ? 0 : 1);
    const notice = elements(view(), "div").find((d) => d.className === "adminNotice");
    assert.equal(notice.children[0], message);
    click("diagnostics");
    const logs = elements(view(), "pre");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].id, original);
    assert.equal(JSON.parse(logs[0].children).candidateId, "previous");
    if (!denied) {
      const controls = buttons().filter((b) => b.children === "viewLog");
      assert.deepEqual(
        controls.map((b) => b["aria-expanded"]),
        [false, true],
      );
      controls[0].onClick();
      assert.equal(JSON.parse(elements(view(), "pre")[0].children).candidateId, "latest");
    }
    click("review");
    const cards = elements(view(), "article");
    assert.equal(cards.length, denied ? 1 : 2);
    assert.equal(cards.at(-1).className, "reviewCard approved");
    if (!denied) assert.equal(cards[0].className, "reviewCard pending");
  });
