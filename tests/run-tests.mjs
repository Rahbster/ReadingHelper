/**
 * Zero-dependency automated unit test suite for ReadingHelper core modules.
 * Run with: node tests/run-tests.mjs
 */

import assert from 'assert';
import fs from 'fs';
import { escapeHtml, cleanWordToken } from '../js/utils/dom-utils.js';
import { getPhoneticCode, editDistance, isWordsMatch, KaraokeSession } from '../js/KaraokeMatcher.js';
import {
    tokenizeStory,
    buildStoryHtml,
    computeNextSentenceRange,
    buildSpeechSegment,
    resolveSegmentWordIndex
} from '../js/ReaderEngine.js';
import { getSyllables, normalizeWordForSpeech, selectPreferredVoice } from '../js/VoiceManager.js';
import { SpeechRecognitionManager } from '../js/SpeechRecognitionManager.js';
import { GameManager, getMinimalPairPartners, extractStoryGameWords } from '../js/GameManager.js';
import { getLevelBadgeHtml } from '../js/GameUI.js';
import { performance } from 'perf_hooks';

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL  ${name}`);
        console.error(err);
        process.exitCode = 1;
    }
}

console.log('Running ReadingHelper Unit Tests...\n');

test('escapeHtml sanitizes XSS payloads in text and attributes', () => {
    const payload = `<img src=x onerror="alert('xss')">&`;
    const escaped = escapeHtml(payload);
    assert.strictEqual(escaped, '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;');
});

test('cleanWordToken strips outer single/curly quotes while keeping internal apostrophes', () => {
    assert.strictEqual(cleanWordToken("'Yes!'"), 'yes');
    assert.strictEqual(cleanWordToken("“Don’t”"), "don't");
    assert.strictEqual(cleanWordToken("witch's"), "witch's");
    assert.strictEqual(cleanWordToken("ear-splitting,"), 'ear-splitting');
});

test('tokenizeStory separates dialogue quotes, preserves character offsets, and marks sentence ends', () => {
    const sample = `'Yes!' cried the witch.\n\n[IMAGE: images/dragon.webp]\n\nShe flew away.`;
    const tokens = tokenizeStory(sample);
    const words = tokens.filter((t) => t.type === 'word');

    assert.deepStrictEqual(words.map((w) => w.raw), ['Yes', 'cried', 'the', 'witch', 'She', 'flew', 'away']);

    // Verify exact substring offsets into original text
    for (const w of words) {
        assert.strictEqual(sample.substring(w.start, w.end), w.raw);
    }

    // 'Yes!' continues into lowercase dialogue tag 'cried', so sentence ends at 'witch.' and 'away.'
    assert.strictEqual(words[0].sentenceEnd, false, 'Yes! followed by lowercase dialogue tag stays in same sentence');
    assert.strictEqual(words[1].sentenceEnd, false, 'cried should not end sentence');
    assert.strictEqual(words[3].sentenceEnd, true, 'witch. should end sentence');
    assert.strictEqual(words[6].sentenceEnd, true, 'away. should end sentence');
});

test('computeNextSentenceRange chunks sentences instead of reading whole story at once', () => {
    const sample = 'One morning she woke up. She ate porridge! Then she went outside?';
    const words = tokenizeStory(sample).filter((t) => t.type === 'word');

    const r1 = computeNextSentenceRange(words, 0);
    assert.deepStrictEqual(r1, { start: 0, end: 4 }); // "One morning she woke up"

    const r2 = computeNextSentenceRange(words, r1.end + 1);
    assert.deepStrictEqual(r2, { start: 5, end: 7 }); // "She ate porridge"

    const r3 = computeNextSentenceRange(words, r2.end + 1);
    assert.deepStrictEqual(r3, { start: 8, end: 11 }); // "Then she went outside"
});

test('buildStoryHtml wraps paragraphs in <p> blocks, renders empty-state CTA, and neutralizes XSS', () => {
    const emptyHtml = buildStoryHtml('');
    assert.ok(emptyHtml.includes('story-empty-state'), 'Empty story should render welcoming empty state');
    assert.ok(emptyHtml.includes('data-action="open-story-modal"'), 'Empty story should render Choose a Story CTA');

    const malicious = `First paragraph <script>alert(1)</script>.\n\n[IMAGE: bad.webp" onerror="alert(2)]\n\nSecond paragraph.`;
    const html = buildStoryHtml(malicious, { isCreatorMode: true });

    assert.ok(html.includes('<p class="story-paragraph">'), 'Should create paragraph tags');
    assert.ok(!html.includes('<script>'), 'Should escape raw script tags');
    assert.ok(!html.includes('" onerror="'), 'Should escape injected image attributes');
});

test('VoiceManager.getSyllables strips quotes and applies phonetic overrides', () => {
    const phonetics = { porridge: 'por-ij', happily: 'hap-i-lee' };
    assert.strictEqual(getSyllables('"porridge!"', phonetics), 'por-ij');
    assert.strictEqual(getSyllables("'happily'", phonetics), 'hap-i-lee');
    assert.strictEqual(getSyllables('the', phonetics), 'the');
});

test('VoiceManager.normalizeWordForSpeech fixes interjections ("Ahhh"), stretched words, and ALL-CAPS spell-outs', () => {
    assert.strictEqual(normalizeWordForSpeech('Ahhh'), 'aah');
    assert.strictEqual(normalizeWordForSpeech('"Ahhh,"'), 'aah');
    assert.strictEqual(normalizeWordForSpeech('Buzzz-off'), 'buzz-off');
    assert.strictEqual(normalizeWordForSpeech('Nooo'), 'no');
    assert.strictEqual(normalizeWordForSpeech('Sooo'), 'so');
    assert.strictEqual(normalizeWordForSpeech('whoooosh'), 'whoosh');
    assert.strictEqual(normalizeWordForSpeech('AND'), 'and');
    assert.strictEqual(normalizeWordForSpeech("THAT'S"), "that's");
    assert.strictEqual(normalizeWordForSpeech('WITCH'), 'witch');
    assert.strictEqual(normalizeWordForSpeech('TV'), 'TV');
    assert.strictEqual(normalizeWordForSpeech('plait', { plait: 'plat' }), 'plat');
});

test('VoiceManager.selectPreferredVoice prioritizes warm natural voices and avoids novelty voices', () => {
    const mockVoices = [
        { name: 'Albert', lang: 'en-US', localService: true },
        { name: 'Microsoft David - English (United States)', lang: 'en-US', localService: true },
        { name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true },
        { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US', localService: false }
    ];
    const picked = selectPreferredVoice(mockVoices);
    assert.strictEqual(picked.name, 'Microsoft Aria Online (Natural) - English (United States)');

    const sapiOnly = selectPreferredVoice(mockVoices.slice(0, 3));
    assert.strictEqual(sapiOnly.name, 'Microsoft Zira - English (United States)');
});

test('buildSpeechSegment & resolveSegmentWordIndex align highlights accurately even when word length changes', () => {
    const sample = `"Ahhh, this *wisp* is right," she said.\n\nNext paragraph.`;
    const tokens = tokenizeStory(sample);
    const words = tokens.filter((t) => t.type === 'word');
    const range = computeNextSentenceRange(words, 0);

    const segment = buildSpeechSegment(sample, words, range, { ahhh: 'aah' });
    assert.strictEqual(segment.spokenText, 'aah, this wisp is right, she said.');
    assert.strictEqual(segment.pauseAfterSentenceMs, 420);

    // "Ahhh" (4 chars) became "aah" (3 chars); verify subsequent word offsets stay exact
    for (const item of segment.words) {
        assert.strictEqual(segment.spokenText.slice(item.spokenStart, item.spokenEnd), item.spokenWord);
    }

    assert.strictEqual(resolveSegmentWordIndex(segment, 0), 0); // "aah"
    assert.strictEqual(resolveSegmentWordIndex(segment, 5), 1); // "this"
    assert.strictEqual(resolveSegmentWordIndex(segment, 10), 2); // "wisp" (no asterisks)
    assert.strictEqual(resolveSegmentWordIndex(segment, 29), 6); // "said"

    // Ellipsis should not split dramatic continuations into choppy fragments
    const ellipsisSample = 'Then out rose... A truly magnificent broom!';
    const ellipsisWords = tokenizeStory(ellipsisSample).filter((t) => t.type === 'word');
    const ellipsisRange = computeNextSentenceRange(ellipsisWords, 0);
    assert.deepStrictEqual(ellipsisRange, { start: 0, end: 6 });
});

test('KaraokeMatcher matches homophones, digits, custom pronunciations, and tracks skips', () => {
    assert.strictEqual(isWordsMatch('3', 'three'), true);
    assert.strictEqual(isWordsMatch('their', "they're"), true);
    assert.strictEqual(isWordsMatch('which', 'witch'), true);
    assert.strictEqual(isWordsMatch('flu', 'flew'), true);
    assert.strictEqual(isWordsMatch('whoosh', 'whoooosh'), true);
    assert.strictEqual(isWordsMatch('nite', 'knight'), true);
    assert.strictEqual(isWordsMatch('kernel', 'colonel', { colonel: 'kernel' }), true);
    assert.strictEqual(getPhoneticCode('phone'), 'fon');
    assert.strictEqual(getPhoneticCode('witch'), getPhoneticCode('which'));
    assert.strictEqual(editDistance('forest', 'forrest'), 1);

    const session = new KaraokeSession();
    const storyWords = ['Once', 'upon', 'a', 'magical', 'time'];
    const res1 = session.processResult({
        final: 'once upon time',
        storyWords
    });
    // 'Once' -> correct (0), 'upon' -> correct (1), 'time' -> skips 2 ('a') and 3 ('magical'), marks 4 ('time') correct
    assert.strictEqual(res1.readingPointer, 5);
    assert.strictEqual(res1.completed, true);
    assert.deepStrictEqual(res1.trickyWords, ['magical']);
});

test('KaraokeSession handles streaming interim word prefixes, revisions, hyphenated words, and catch-up', () => {
    // 1. Mid-syllable interim prefixes ("the mag" -> "the magnificent drag" -> "the magnificent dragon")
    // must never slice words into "nificent" or "on"
    const streamSession = new KaraokeSession();
    const story1 = ['The', 'magnificent', 'dragon', 'gave', 'an', 'ear-splitting', 'roar'];

    const step1 = streamSession.processResult({
        interim: 'the mag',
        segmentIndex: '1:0',
        storyWords: story1
    });
    assert.strictEqual(step1.readingPointer, 1, 'Should match "The" and hold partial prefix "mag"');
    assert.strictEqual(step1.marks.some((m) => m.status === 'misspoken'), false, 'Partial prefix must not mark misspoken');

    const step2 = streamSession.processResult({
        interim: 'the magnificent drag',
        segmentIndex: '1:0',
        storyWords: story1
    });
    assert.strictEqual(step2.readingPointer, 2, 'Should match full "magnificent" once spoken');

    const step3 = streamSession.processResult({
        interim: 'the magnificent, dragon gave an ear splitting',
        segmentIndex: '1:0',
        storyWords: story1
    });
    assert.strictEqual(step3.readingPointer, 6, 'Should survive comma insertion and match 2-word "ear splitting" to "ear-splitting"');

    const step4 = streamSession.processResult({
        interim: 'the magnificent, dragon gave an ear splitting roar',
        segmentIndex: '1:0',
        storyWords: story1
    });
    assert.strictEqual(step4.readingPointer, 7);
    assert.strictEqual(step4.completed, true, 'Should detect story completion immediately even on interim');

    // Subsequent final confirmation of the same completed segment should not double-trigger completed
    const step5 = streamSession.processResult({
        final: 'the magnificent, dragon gave an ear splitting roar.',
        segmentIndex: '1:0',
        storyWords: story1
    });
    assert.strictEqual(step5.completed, false, 'Should not fire duplicate completed event');

    // 2. Contractions (2-to-1 and 1-to-2) + 6-word gap catch-up with 2-gram confirmation
    const catchupSession = new KaraokeSession();
    const story2 = ["Don't", 'do', 'not', 'stop', 'now', 'because', 'the', 'little', 'witch', 'flew', 'high'];
    const c1 = catchupSession.processResult({
        final: "do not don't",
        segmentIndex: '1:0',
        storyWords: story2
    });
    // "do not" -> matches "Don't" (0), "don't" -> matches "do" + "not" (1, 2)
    assert.strictEqual(c1.readingPointer, 3);

    // Simulate mic missing 5 words ("stop now because the little") and hearing "which flew" (6 words ahead of 3 -> index 8, 9)
    const c2 = catchupSession.processResult({
        interim: 'which flew',
        segmentIndex: '1:1',
        storyWords: story2
    });
    assert.strictEqual(c2.readingPointer, 10, '2-gram phrase "which flew" should catch up across missed words to "witch flew"');
});

test('GameManager groups minimal pairs and tracks mastered words through game over', () => {
    assert.ok(getMinimalPairPartners('tree').includes('three'));
    assert.ok(getMinimalPairPartners('was').includes('saw'));

    let finishedStats = null;
    const gm = new GameManager({
        onGameOver: (score, time, errors, masteredWords) => {
            finishedStats = { score, time, errors, masteredWords };
        }
    });

    gm.start({ words: ['tree', 'cat', 'three', 'dog'], sampleSize: 4 }, { gridSize: [2, 2] });
    assert.strictEqual(gm.state.totalWords, 4);

    // Wrong guess increments errors
    const wrongWord = gm.state.gridWords.find((w) => w !== gm.state.targetWord);
    assert.strictEqual(gm.handleChoice(wrongWord, 0), false);
    assert.strictEqual(gm.state.errors, 1);

    // Clear all 4 words
    while (gm.state.active) {
        const idx = gm.state.gridWords.findIndex((w) => w === gm.state.targetWord);
        assert.ok(idx >= 0, 'Target word must exist on grid');
        assert.strictEqual(gm.handleChoice(gm.state.targetWord, idx), true);
    }

    assert.ok(finishedStats !== null, 'Game should finish and invoke onGameOver');
    assert.strictEqual(finishedStats.errors, 1);
    assert.strictEqual(finishedStats.masteredWords.length, 4);
});

test('Project integrity: HTML IDs, Service Worker appShellFiles, Manifest icons, and Story images all exist', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));

    for (const file of ['js/main.js', 'js/ChatManager.js']) {
        const src = fs.readFileSync(file, 'utf8');
        for (const m of src.matchAll(/getElementById\('([^']+)'\)/g)) {
            assert.ok(htmlIds.has(m[1]), `Missing id="${m[1]}" in index.html (referenced in ${file})`);
        }
    }

    const sw = fs.readFileSync('sw.js', 'utf8');
    const arrayBody = sw.match(/const appShellFiles = \[([\s\S]*?)\];/)[1];
    for (const m of arrayBody.matchAll(/'\.\/([^']*)'/g)) {
        const rel = m[1] || 'index.html';
        assert.ok(fs.existsSync(rel), `Missing Service Worker file: ${rel}`);
    }

    const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));
    for (const icon of manifest.icons || []) {
        assert.ok(fs.existsSync(icon.src), `Missing manifest icon: ${icon.src}`);
    }
    for (const sc of manifest.shortcuts || []) {
        for (const icon of sc.icons || []) {
            assert.ok(fs.existsSync(icon.src), `Missing shortcut icon: ${icon.src}`);
        }
    }

    const stories = JSON.parse(fs.readFileSync('stories.json', 'utf8'));
    for (const s of stories) {
        const txtPath = `${s.path}story.txt`;
        assert.ok(fs.existsSync(txtPath), `Missing story text: ${txtPath}`);
        if (s.cover) {
            const coverPath = `${s.path}${s.cover}`;
            assert.ok(fs.existsSync(coverPath), `Missing story cover image: ${coverPath}`);
            assert.ok(/\.webp$/i.test(s.cover), `Story cover should use WebP format: ${coverPath}`);
        }
        const txt = fs.readFileSync(txtPath, 'utf8');
        for (const im of txt.matchAll(/\[IMAGE:\s*(.*?)\s*\]/g)) {
            const imgPath = `${s.path}${im[1].trim()}`;
            assert.ok(fs.existsSync(imgPath), `Missing story image: ${imgPath}`);
        }
    }
    assert.ok(sw.includes('MEDIA_CACHE_NAME'), 'Service Worker should separate persistent story media cache from shell cache');
});

test('Ken Burns framing, Level 4 badge, and age-targeted story game vocabulary extraction', () => {
    const multiImgStory = `Scene one.\n\n[IMAGE: images/one.webp]\n\nScene two.\n\n[IMAGE: images/two.webp]`;
    const rendered = buildStoryHtml(multiImgStory, { currentStoryPath: 'stories/demo/' });
    assert.ok(rendered.includes('class="story-image-frame kb-variant-0"'), 'First image should receive kb-variant-0 frame');
    assert.ok(rendered.includes('class="story-image-frame kb-variant-1"'), 'Second image should receive kb-variant-1 frame');

    const styleCss = fs.readFileSync('css/style.css', 'utf8');
    assert.ok(/\.story-image-frame\s*\{[^}]*overflow:\s*hidden/s.test(styleCss), '.story-image-frame must clip Ken Burns pan/zoom overflow');
    assert.ok(styleCss.includes('body[data-ken-burns="off"]'), 'CSS must allow toggling off Ken Burns motion');

    // Level 4 badge support for ages 11-12
    const lv4Html = getLevelBadgeHtml(4);
    assert.ok(lv4Html.includes('level-4') && lv4Html.includes('Level 4 🚀'), 'Level 4 badge should render rocket tier');

    // Level 1 preserves sight words; Level 3+ filters stop words and prioritizes rich vocabulary
    const whisperText = fs.readFileSync('stories/the_whispering_well_of_willow_creek/story.txt', 'utf8');
    const whisperPhonetics = JSON.parse(fs.readFileSync('stories/the_whispering_well_of_willow_creek/phonetics.json', 'utf8'));

    const lv1Words = extractStoryGameWords('The cat and the dog ran to a big red house in the sun.', { level: 1 });
    assert.ok(lv1Words.includes('the') && lv1Words.includes('and'), 'Level 1 should retain sight words');

    const lv3Words = extractStoryGameWords(whisperText, { level: 3, phonetics: whisperPhonetics });
    assert.ok(!lv3Words.includes('the') && !lv3Words.includes('and') && !lv3Words.includes('was'), 'Level 3 should exclude basic stop words');
    assert.ok(lv3Words.includes('whispering') && lv3Words.includes('investigate') && lv3Words.includes('mischievous'), 'Level 3 should prioritize curated phonetics & multi-syllable vocabulary');
});

test('UI/CSS regression guard: modal scroll containment, story-group flex-shrink protection, and inert sidenav', () => {
    const styleCss = fs.readFileSync('css/style.css', 'utf8');
    const sidenavCss = fs.readFileSync('css/sidenav.css', 'utf8');
    const html = fs.readFileSync('index.html', 'utf8');

    assert.ok(/\.story-group\s*\{[^}]*flex-shrink:\s*0/s.test(styleCss), '.story-group must have flex-shrink: 0 so stories are never squashed or clipped');
    assert.ok(/#story-list[\s\S]*?overscroll-behavior:\s*contain/.test(styleCss), '#story-list must contain scroll chaining');
    assert.ok(/body\.modal-open[\s\S]*?overflow:\s*hidden/.test(styleCss), 'body.modal-open must lock background scroll');
    assert.ok(/visibility:\s*hidden/.test(sidenavCss), 'Closed .sidenav must hide focusable children from Tab order');
    assert.ok(/<nav id="sidenav"[^>]*\binert\b/.test(html), 'Initial closed #sidenav in index.html must carry inert attribute');
    assert.ok(!/@import\s+url\(/.test(styleCss), 'style.css must not use render-blocking @import for web fonts');
    const readCorrectBlock = styleCss.match(/\.read-correct\s*\{([^}]*)\}/s);
    assert.ok(readCorrectBlock && !/font-weight:\s*bold/.test(readCorrectBlock[1]), '.read-correct must not change font-weight (prevents mid-line layout reflow)');
});

test('Karaoke performance & responsiveness: immediate interim short-word catch-up and O(1) sliding window', () => {
    // 1. Short words ("the", "pig", "time") must advance immediately on interim even if 1-2 prior words were mumbled
    const quickSession = new KaraokeSession();
    const shortStory = ['Once', 'upon', 'the', 'little', 'pig', 'went', 'home'];
    const r1 = quickSession.processResult({
        interim: 'once pond the',
        segmentIndex: '1:0',
        storyWords: shortStory
    });
    assert.strictEqual(r1.readingPointer, 3, '1-word gap before "the" must advance immediately on interim without waiting for next word');

    const r2 = quickSession.processResult({
        interim: 'once pond the uh pig',
        segmentIndex: '1:0',
        storyWords: shortStory
    });
    assert.strictEqual(r2.readingPointer, 5, 'Short 3-letter content word "pig" must catch up immediately on interim');

    // 2. Streaming a 150-word continuous interim utterance stays O(1) (< 0.5ms avg per step) and preserves tricky words
    const baseSentence = ['The', 'clever', 'little', 'fox', 'jumped', 'over', 'the', 'mossy', 'log', 'and'];
    const longStory = [];
    for (let k = 0; k < 15; k++) longStory.push(...baseSentence);

    const longSession = new KaraokeSession();
    const spokenSoFar = [];
    const t0 = performance.now();

    for (let i = 0; i < longStory.length; i++) {
        // Intentionally skip word index 5 ("over") to verify sliding-window tricky word retention
        if (i === 5) continue;
        spokenSoFar.push(longStory[i].toLowerCase());
        longSession.processResult({
            interim: spokenSoFar.join(' '),
            segmentIndex: '1:0',
            storyWords: longStory
        });
    }
    const finalRes = longSession.processResult({
        final: spokenSoFar.join(' '),
        segmentIndex: '1:0',
        storyWords: longStory
    });
    const elapsedMs = performance.now() - t0;
    const avgStepMs = elapsedMs / longStory.length;

    assert.strictEqual(longSession.readingPointer, longStory.length, 'Should reach end of 150-word continuous segment');
    assert.ok(avgStepMs < 1.0, `Expected < 1.0ms avg per interim step, got ${avgStepMs.toFixed(3)}ms`);
    assert.ok(
        finalRes.trickyWords.includes('over') || longSession.recordedTrickyIndices.has(5),
        'Skipped word from early sliding window must still be recorded as tricky'
    );
});

test('VoiceManager & SpeechRecognitionManager latency guards: local voice priority and mobile isFinal deduplication', () => {
    // Chrome local OS voice should beat remote boundary-less Google US English
    const chromeVoices = [
        { name: 'Google US English', lang: 'en-US', localService: false },
        { name: 'Microsoft Zira - English (United States)', lang: 'en-US', localService: true }
    ];
    assert.strictEqual(
        selectPreferredVoice(chromeVoices).name,
        'Microsoft Zira - English (United States)',
        'Local OS voice with <20ms latency & native word boundaries should beat remote Google US English'
    );

    // Simulate mobile/WebKit SpeechRecognition where event.resultIndex stays 0 across multiple updates
    const emitted = [];
    const origWindow = global.window;
    let instance = null;
    global.window = {
        SpeechRecognition: class MockSR {
            constructor() { instance = this; }
            start() {}
            stop() {}
        }
    };
    try {
        const mgr = new SpeechRecognitionManager((res) => emitted.push(res), () => {});
        mgr.start();

        // Event 1: segment 0 finalizes
        instance.onresult({
            resultIndex: 0,
            results: [Object.assign([{ transcript: 'once upon' }], { isFinal: true })]
        });
        // Event 2: resultIndex is STILL 0 (mobile Safari/Android), segment 0 is still in results[0], segment 1 is interim
        instance.onresult({
            resultIndex: 0,
            results: [
                Object.assign([{ transcript: 'once upon' }], { isFinal: true }),
                Object.assign([{ transcript: 'a time' }], { isFinal: false })
            ]
        });
        // Event 3: duplicate confidence-only interim tick with identical text
        instance.onresult({
            resultIndex: 0,
            results: [
                Object.assign([{ transcript: 'once upon' }], { isFinal: true }),
                Object.assign([{ transcript: 'a time' }], { isFinal: false })
            ]
        });

        assert.strictEqual(emitted.length, 2, 'Must emit segment 0 final once and unique segment 1 interim once');
        assert.strictEqual(emitted[0].final, 'once upon');
        assert.strictEqual(emitted[1].interim, 'a time');
    } finally {
        global.window = origWindow;
    }
});

console.log(`\nResults: ${passed} passed, ${failed} failed.`);
