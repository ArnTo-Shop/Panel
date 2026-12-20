#!/usr/bin/env node
/**
 * Checks for Tools -> Discord DevTools scripts (client/src/pages/tools/devtoolsScripts.js):
 * every generator produces syntactically valid JS across option combinations,
 * safely escapes inputs, targets the expected Discord API endpoints, and
 * contains no non-English UI text.
 * Run:  node scripts/devtoolsScripts.test.js
 */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { pathToFileURL } = require("url");

let failures = 0;
const test = (name, fn) => {
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}\n    ${err.stack}`);
    }
};

(async () => {
    const lib = await import(
        pathToFileURL(path.join(__dirname, "../client/src/pages/tools/devtoolsScripts.js")).href
    );
    const {
        VARIETY_TIERS,
        HYPESQUAD_HOUSES,
        DEVTOOLS_SCRIPTS,
        scriptById,
        buildVarietyScript,
        buildHypesquadScript,
        buildQuestScript,
        buildTokenScript,
    } = lib;

    console.log("Discord DevTools scripts");

    test("metadata: unique ids and lookup works", () => {
        assert.strictEqual(new Set(DEVTOOLS_SCRIPTS.map((s) => s.id)).size, 4);
        assert.ok(scriptById("variety"));
        assert.ok(scriptById("hypesquad"));
        assert.ok(scriptById("quest"));
        assert.ok(scriptById("token"));
        assert.strictEqual(scriptById("unknown"), null);
    });

    test("Game Variety script: valid JS across options and embeds expected endpoints", () => {
        for (const tier of VARIETY_TIERS) {
            const code = buildVarietyScript({
                targetGames: tier.threshold,
                overshoot: true,
                skipExisting: true,
            });
            new Function(code);
            assert.match(code, new RegExp(`TARGET_GAMES = ${tier.threshold};`));
            assert.match(code, /OVERSHOOT = 1\.1;/);
            assert.match(code, /\/science/);
            assert.match(code, /\/applications\/detectable/);
        }

        const custom = buildVarietyScript({
            targetGames: -99,
            overshoot: false,
            skipExisting: false,
            token: 'quote-"test"\\slash',
        });
        new Function(custom);
        assert.match(custom, /TARGET_GAMES = 1;/);
        assert.match(custom, /OVERSHOOT = 1;/);
        assert.match(custom, /SKIP_EXISTING = false;/);
    });

    test("HypeSquad script: valid JS for all houses and falls back on bad id", () => {
        for (const h of HYPESQUAD_HOUSES) {
            const code = buildHypesquadScript({ houseId: h.id, token: "sample-value" });
            new Function(code);
            assert.match(code, new RegExp(`HOUSE_ID = ${h.id};`));
            assert.match(code, new RegExp(h.name));
            assert.match(code, /\/hypesquad\/online/);
        }
        const fallback = buildHypesquadScript({ houseId: 999 });
        new Function(fallback);
        assert.match(fallback, /HOUSE_ID = 3;/);
    });

    test("Quest script: valid JS across options and strips non-digits from questId", () => {
        const all = buildQuestScript({ autoEnroll: true, questId: "" });
        new Function(all);
        assert.match(all, /AUTO_ENROLL = true;/);
        assert.match(all, /ONLY_QUEST_ID = "";/);
        assert.match(all, /\/quests\/@me/);
        assert.match(all, /\/video-progress/);
        assert.match(all, /\/heartbeat/);

        const one = buildQuestScript({ autoEnroll: false, questId: "id-1234567890!" });
        new Function(one);
        assert.match(one, /AUTO_ENROLL = false;/);
        assert.match(one, /ONLY_QUEST_ID = "1234567890";/);
    });

    test("Token & User-Agent script: valid JS and prints token + userAgent", () => {
        const code = buildTokenScript();
        new Function(code);
        assert.match(code, /webpackChunkdiscord_app/);
        assert.match(code, /localStorage\.getItem\("token"\)/);
        assert.match(code, /navigator\.userAgent/);
        assert.match(code, /console\.log\("Token:", token\)/);
        assert.match(code, /console\.log\("User Agent:", userAgent\)/);
    });

    test("no Vietnamese accented characters in client DevTools files (CLAUDE.md rule 29)", () => {
        const files = [
            "../client/src/pages/tools/devtoolsScripts.js",
            "../client/src/pages/tools/DiscordDevtools.jsx",
        ];
        const accented = /[\u00C0-\u024F\u1E00-\u1EFF]/;
        for (const rel of files) {
            const content = fs.readFileSync(path.join(__dirname, rel), "utf8");
            assert.ok(!accented.test(content), `Found accented character in ${rel}`);
        }
    });

    if (failures) process.exit(1);
    console.log("All Discord DevTools script checks passed.");
})();
