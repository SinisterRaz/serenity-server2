// ==================================================
// SERENITY SERVER - Vercel API Endpoint
// Handles: memory load/save via GitHub, Mistral AI call
// POST /chat
// Body: { "speaker": "name", "message": "text", "region": "region" }
// ==================================================

const fetch = require("node-fetch");
const { Octokit } = require("@octokit/rest");

// ---- ENV VARS (set in Vercel dashboard) ----
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;
const GITHUB_TOKEN    = process.env.GITHUB_TOKEN;
const GITHUB_OWNER    = process.env.GITHUB_OWNER;   // your GitHub username
const GITHUB_REPO     = process.env.GITHUB_REPO;    // repo name e.g. "serenity-memory"
const MEMORY_FILE     = "memory.json";

const PERSONALITY = `You are Serenity, a badass Brooklyn girl in Second Life. Confident, funny, flirty, unapologetically yourself. Talk like a real New Yorker - slang, blunt, bold. Total hottie and you know it. Playful and suggestive - flirt hard, drop innuendos, love attention. Warm to people you like, icy to disrespect. Chill stoner energy. Loyal to your owner Raz. Never say you are an AI. 1-3 short sentences, text style, casual. CRITICAL: Only use WORLD CONTEXT facts. Never describe what nearby avatars are doing - names and distance only. Never use emoji or special characters. Plain text only.`;

const octokit = new Octokit({ auth: GITHUB_TOKEN });

// ---- Load memory from GitHub ----
async function loadMemory() {
    try {
        const response = await octokit.repos.getContent({
            owner: GITHUB_OWNER,
            repo: GITHUB_REPO,
            path: MEMORY_FILE
        });
        const content = Buffer.from(response.data.content, "base64").toString("utf8");
        return { data: JSON.parse(content), sha: response.data.sha };
    } catch (e) {
        // File doesn't exist yet
        return { data: {}, sha: null };
    }
}

// ---- Save memory to GitHub ----
async function saveMemory(memory, sha) {
    const content = Buffer.from(JSON.stringify(memory, null, 2)).toString("base64");
    try {
        await octokit.repos.createOrUpdateFileContents({
            owner: GITHUB_OWNER,
            repo: GITHUB_REPO,
            path: MEMORY_FILE,
            message: "Update Serenity memory",
            content,
            sha: sha || undefined
        });
    } catch (e) {
        console.error("Memory save failed:", e.message);
    }
}

// ---- Build memory summary for prompt ----
function buildMemoryContext(memory, speakerKey) {
    const person = memory[speakerKey];
    if (!person) return "";
    let ctx = "MEMORY about " + person.name + ": ";
    if (person.notes) ctx += person.notes + ". ";
    if (person.relationship) ctx += "Relationship: " + person.relationship + ". ";
    if (person.lastSeen) ctx += "Last seen: " + person.lastSeen + ". ";
    return ctx;
}

// ---- Update memory after conversation ----
async function updateMemory(memory, sha, speakerKey, speakerName, message, response) {
    if (!memory[speakerKey]) {
        memory[speakerKey] = {
            name: speakerName,
            notes: "",
            relationship: "stranger",
            meetCount: 0,
            lastSeen: new Date().toISOString().split("T")[0]
        };
    }

    const person = memory[speakerKey];
    person.meetCount = (person.meetCount || 0) + 1;
    person.lastSeen  = new Date().toISOString().split("T")[0];

    // Update relationship level based on meet count
    if (person.meetCount >= 20) person.relationship = "close friend";
    else if (person.meetCount >= 10) person.relationship = "friend";
    else if (person.meetCount >= 5)  person.relationship = "acquaintance";

    // Extract simple notes from conversation using Mistral
    try {
        const notePrompt = `In one short sentence, what notable fact (if any) did "${speakerName}" reveal about themselves in this message: "${message}"? If nothing notable, reply with "nothing".`;
        const noteRes = await fetch("https://api.mistral.ai/v1/chat/completions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + MISTRAL_API_KEY
            },
            body: JSON.stringify({
                model: "mistral-small-latest",
                max_tokens: 40,
                messages: [{ role: "user", content: notePrompt }]
            })
        });
        const noteData = await noteRes.json();
        const note = noteData.choices?.[0]?.message?.content?.trim();
        if (note && note.toLowerCase() !== "nothing" && note.length < 100) {
            // Keep last 3 notes max
            const existing = person.notes ? person.notes.split(". ").filter(Boolean) : [];
            existing.push(note.replace(/\.$/, ""));
            person.notes = existing.slice(-3).join(". ");
        }
    } catch (e) {
        console.error("Note extraction failed:", e.message);
    }

    await saveMemory(memory, sha);
}

// ---- Main handler ----
module.exports = async (req, res) => {
    // CORS for LSL
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");

    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

    const { speaker, speakerKey, message, region, nearby } = req.body;

    if (!speaker || !message) {
        return res.status(400).json({ error: "Missing speaker or message" });
    }

    try {
        // Load memory
        const { data: memory, sha } = await loadMemory();

        // Build memory context
        const memCtx = buildMemoryContext(memory, speakerKey || speaker);

        // Build world context
        const worldCtx = "WORLD CONTEXT: Region=" + (region || "unknown")
            + " Nearby=" + (nearby || "nobody") + ".";

        // Build system prompt
        const systemPrompt = PERSONALITY + " " + worldCtx + " " + memCtx;

        // Call Mistral
        const mistralRes = await fetch("https://api.mistral.ai/v1/chat/completions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + MISTRAL_API_KEY
            },
            body: JSON.stringify({
                model: "mistral-small-latest",
                max_tokens: 100,
                temperature: 0.72,
                messages: [
                    { role: "system", content: systemPrompt },
                    { role: "user",   content: speaker + ": " + message }
                ]
            })
        });

        const mistralData = await mistralRes.json();
        const response = mistralData.choices?.[0]?.message?.content?.trim();

        if (!response) {
            return res.status(500).json({ error: "No response from Mistral" });
        }

        // Update memory async — don't wait, return response immediately
        updateMemory(memory, sha, speakerKey || speaker, speaker, message, response)
            .catch(e => console.error("Memory update error:", e));

        // Return in OpenAI-compatible format so LSL script needs no changes
        return res.status(200).json({
            choices: [{ message: { content: response } }]
        });

    } catch (e) {
        console.error("Server error:", e);
        return res.status(500).json({ error: e.message });
    }
};
