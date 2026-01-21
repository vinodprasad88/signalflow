import mockFeedback from "../mock-feedback.json";

export default {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);

    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (url.pathname === "/dashboard") {
      // ---------- Helpers ----------
      const escapeHtml = (input: unknown) => {
        return String(input ?? "")
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;")
          .replaceAll("'", "&#039;");
      };

      const safeParseAiJson = (raw: string) => {
        const stripCodeFences = (text: string) => {
          let t = text.replace(/```(?:json)?/gi, "");
          t = t.replace(/```/g, "");
          t = t.trim();
          if (t.toLowerCase().startsWith("json\n")) {
            t = t.slice(5);
          }
          return t.trim();
        };

        const extractFirstBalancedJsonObject = (text: string) => {
          const t = stripCodeFences(text);
          for (let i = 0; i < t.length; i++) {
            if (t[i] !== "{") continue;
            let depth = 0;
            let inString = false;
            let escaping = false;
            for (let j = i; j < t.length; j++) {
              const ch = t[j];
              if (inString) {
                if (escaping) {
                  escaping = false;
                  continue;
                }
                if (ch === "\\") {
                  escaping = true;
                  continue;
                }
                if (ch === '"') {
                  inString = false;
                }
                continue;
              }

              if (ch === '"') {
                inString = true;
                continue;
              }
              if (ch === "{") depth++;
              if (ch === "}") depth--;
              if (depth === 0) {
                return t.slice(i, j + 1);
              }
              if (depth < 0) break;
            }
          }
          throw new Error("No JSON object found");
        };

        const jsonCandidate = extractFirstBalancedJsonObject(raw);
        return JSON.parse(jsonCandidate);
      };

      const normalizeStringArray = (value: any) => {
        const toLines = (s: string) => {
          return s
            .split(/\r?\n/)
            .map((x) => x.replace(/^\s*[-*•\d.]+\s*/, "").trim())
            .filter(Boolean);
        };
        if (Array.isArray(value)) {
          return value
            .flatMap((x) => (typeof x === "string" ? toLines(x) : [String(x ?? "")]))
            .map((x) => x.trim())
            .filter(Boolean);
        }
        if (typeof value === "string") return toLines(value);
        return [];
      };

      type Priority = "P0" | "P1" | "P2";
      type Urgency = "High" | "Medium" | "Low";
      type Insight = {
        title: string;
        priority: Priority;
        urgency: Urgency;
        impact: string;
        evidence: string;
        recommended_action: string;
      };

      const normalizePriority = (value: any): Priority => {
        const v = String(value ?? "").toUpperCase().trim();
        if (v === "P0" || v === "P1" || v === "P2") return v;
        return "P1";
      };

      const normalizeUrgency = (value: any): Urgency => {
        const v = String(value ?? "").toLowerCase().trim();
        if (v === "high") return "High";
        if (v === "medium") return "Medium";
        if (v === "low") return "Low";
        return "Medium";
      };

      const normalizeInsight = (value: any): Insight | null => {
        if (!value || typeof value !== "object") return null;
        const title = String((value as any).title ?? "").trim();
        const impact =
          typeof (value as any).impact === "string"
            ? String((value as any).impact).trim()
            : normalizeStringArray((value as any).impact).join(" ").trim();
        const evidence =
          typeof (value as any).evidence === "string"
            ? String((value as any).evidence).trim()
            : normalizeStringArray((value as any).evidence).join(" ").trim();
        const recommended_action =
          typeof (value as any).recommended_action === "string"
            ? String((value as any).recommended_action).trim()
            : normalizeStringArray((value as any).recommended_action).join(" ").trim();
        if (!title) return null;
        return {
          title,
          priority: normalizePriority((value as any).priority),
          urgency: normalizeUrgency((value as any).urgency),
          impact: impact || "Impact not provided.",
          evidence: evidence || "Evidence not provided.",
          recommended_action: recommended_action || "Action not provided.",
        };
      };

      const normalizeBrief = (value: any) => {
        const rawInsights = Array.isArray(value?.insights) ? value.insights : [];
        const insights = rawInsights
          .map(normalizeInsight)
          .filter((x: any): x is Insight => Boolean(x))
          .slice(0, 8);
        return { insights };
      };

      const buildHeuristicInsights = (items: Array<{ source: string; content: string }>) => {
        const text = items.map((x) => `${x.source}: ${x.content}`.toLowerCase()).join("\n");
        const sourceCounts: Record<string, number> = {};
        for (const i of items) sourceCounts[i.source] = (sourceCounts[i.source] || 0) + 1;
        const topSources = Object.entries(sourceCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([s, n]) => `${s} (${n})`);

        const pickEvidence = (re: RegExp) => {
          const reNoG = new RegExp(re.source, "i");
          const hits = items
            .filter((x) => reNoG.test(x.content.toLowerCase()))
            .slice(0, 2)
            .map((x) => `${x.source}: ${x.content}`);
          return hits.length ? hits.join(" | ") : `Top sources: ${topSources.join(", ")}`;
        };

        const score = (re: RegExp) => {
          re.lastIndex = 0;
          return (text.match(re) || []).length;
        };

        const hasUrgentWords = /downtime|urgent|blocking|churn/i.test(text);
        const total = items.length;
        const insights: Insight[] = [];

        const rateCount = score(/rate\s*limit|429|quota|throttle/gi);
        if (rateCount > 0) {
          insights.push({
            title: "Rate limits are blocking CI / production deploys",
            priority: rateCount >= 4 || hasUrgentWords ? "P0" : "P1",
            urgency: hasUrgentWords ? "High" : "High",
            impact:
              "Release pipeline failures and deploy downtime risk; reduces trust and increases engineering time.",
            evidence: pickEvidence(/rate\s*limit|429|quota|throttle/gi),
            recommended_action:
              "Improve 429/rate-limit errors with quota name, reset window, and concrete mitigation steps for CI and prod.",
          });
        }

        const deployCount = score(/deploy|release|pipeline|ci|logs?|debug|opaque|error message/gi);
        if (deployCount > 0) {
          insights.push({
            title: "Deploy failures are hard to debug due to vague logs",
            priority: deployCount >= 4 ? "P1" : "P2",
            urgency: hasUrgentWords ? "High" : "Medium",
            impact: "Higher MTTR and slower shipping velocity; increases support load.",
            evidence: pickEvidence(/deploy|release|pipeline|ci|logs?|debug|opaque|error message/gi),
            recommended_action:
              "Add deploy error guidance: human-readable causes, suggested fixes, and links to exact docs; improve log clarity.",
          });
        }

        const pricingCount = score(/pricing|bill|billed|costs?|spike|unpredictable|transparent/gi);
        if (pricingCount > 0) {
          insights.push({
            title: "Pricing feels unpredictable after traffic spikes",
            priority: pricingCount >= 4 ? "P1" : "P2",
            urgency: "Medium",
            impact: "Expansion and adoption risk; prospects delay decisions due to fear of surprise bills.",
            evidence: pickEvidence(/pricing|bill|billed|costs?|spike|unpredictable|transparent/gi),
            recommended_action:
              "Improve pricing transparency: pre-launch estimator, spike alerts, and clearer billing breakdown by request type.",
          });
        }

        const docsCount = score(/docs?|documentation|guide|onboarding|unclear|hard to understand/gi);
        if (docsCount > 0) {
          insights.push({
            title: "Documentation gaps increase time-to-first-success",
            priority: docsCount >= 4 ? "P2" : "P2",
            urgency: "Low",
            impact: "Slower onboarding; increases support/community load; reduces conversion from experiment to production.",
            evidence: pickEvidence(/docs?|documentation|guide|onboarding|unclear|hard to understand/gi),
            recommended_action:
              "Consolidate rate limit + pricing + deploy troubleshooting docs into a single onboarding path with concrete checklists.",
          });
        }

        if (!insights.length) {
          insights.push({
            title: "No dominant theme detected",
            priority: "P2",
            urgency: "Low",
            impact: `Feedback is spread across ${total} items; no clear concentration detected.`,
            evidence: `Top sources: ${topSources.join(", ")}`,
            recommended_action: "Collect more feedback and tag it by category to improve signal quality.",
          });
        }

        return { insights: insights.slice(0, 8) };
      };

      // ---------- Aggregate data ----------
      const feedback = (mockFeedback ?? []).filter(
        (f: any) => f && typeof f.source === "string" && typeof f.content === "string"
      );
      const totalCount = feedback.length;

      const sourceCounts: Record<string, number> = {};
      for (const f of feedback) {
        sourceCounts[f.source] = (sourceCounts[f.source] || 0) + 1;
      }

      const sources = Object.keys(sourceCounts).sort((a, b) => a.localeCompare(b));
      const sourceValues = sources.map((s) => sourceCounts[s]);

      // ---------- Prepare AI input ----------
      // Keep the prompt simple and stable: this is an intern prototype.
      const feedbackText = feedback
        .map((f: any, idx: number) => `#${idx + 1}\nsource: ${f.source}\ncontent: ${f.content}`)
        .join("\n\n");

      // ---------- Workers AI (PM Insights) ----------
      let brief: { insights: Insight[] } = { insights: [] };
      let aiError: string | null = null;
      let aiRawOutput: string | null = null;

      try {
        const aiResponse = await env.AI.run("@cf/meta/llama-3-8b-instruct", {
          messages: [
            {
              role: "system",
              content:
                "You are a Product Manager writing a daily PM brief. Output MUST be exactly one valid JSON object with the required schema. No markdown, no code fences, no prose. Use only allowed enum values for priority and urgency.",
            },
            {
              role: "user",
              content: `Create a decision-oriented PM brief by identifying recurring problems across sources and what a PM should do first.\n\nReturn EXACTLY one JSON object matching this schema (no extra keys):\n{\n  \"insights\": [\n    {\n      \"title\": \"...\",\n      \"priority\": \"P0\" | \"P1\" | \"P2\",\n      \"urgency\": \"High\" | \"Medium\" | \"Low\",\n      \"impact\": \"...\",\n      \"evidence\": \"...\",\n      \"recommended_action\": \"...\"\n    }\n  ]\n}\n\nRules:\n- Output JSON only (no markdown, no code fences, no backticks).\n- insights.length: 3 to 6 (if possible).\n- evidence must reference sources and/or short paraphrases from the feedback.\n- title must be specific (not generic).\n- impact must explain business/product impact (shipping velocity, churn risk, trust, adoption).\n\nFeedback (analyze ALL items):\n${feedbackText}`,
            },
          ],
        });

        const aiText =
          typeof aiResponse === "string"
            ? aiResponse
            : typeof aiResponse?.response === "string"
              ? aiResponse.response
              : "";
        aiRawOutput = aiText;

        const parsed = safeParseAiJson(aiText);
        brief = normalizeBrief(parsed);
        if (!brief.insights.length) {
          aiError = "AI returned no usable insights";
          brief = buildHeuristicInsights(feedback);
        }
      } catch (err: any) {
        aiError = err?.message ? String(err.message) : "Failed to parse AI output";
        const raw = aiRawOutput ?? "";
        const preview = raw.length > 4000 ? `${raw.slice(0, 4000)}...` : raw;
        console.warn("Workers AI output parse failure:", aiError);
        console.warn("Raw AI output (preview):", preview);
        brief = buildHeuristicInsights(feedback);
      }

      // ---------- Render HTML (server-side) ----------
      const priorityBadgeStyle = (p: Priority) => {
        if (p === "P0") return "background:#fee2e2;color:#991b1b;border:1px solid #fecaca;";
        if (p === "P1") return "background:#ffedd5;color:#9a3412;border:1px solid #fed7aa;";
        return "background:#e0e7ff;color:#3730a3;border:1px solid #c7d2fe;";
      };

      const html = `
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>SignalFlow - PM Dashboard</title>
    <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
    <style>
      body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; padding: 24px; max-width: 1100px; margin: 0 auto; color: #111; }
      h1 { margin: 0 0 16px; }
      section { padding: 16px 0; }
      .grid { display: grid; grid-template-columns: 1fr; gap: 16px; }
      @media (min-width: 900px) { .grid { grid-template-columns: 1fr 1fr 1fr; } }
      .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 12px 14px; background: #fff; }
      .muted { color: #6b7280; }
      ul { margin: 8px 0 0; padding-left: 18px; }
      table { width: 100%; border-collapse: collapse; margin-top: 10px; }
      th, td { border-bottom: 1px solid #e5e7eb; padding: 10px 8px; vertical-align: top; text-align: left; }
      th { background: #f9fafb; }
      .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #eef2ff; color: #3730a3; font-size: 12px; }
      .error { border: 1px solid #fecaca; background: #fff1f2; color: #9f1239; padding: 10px 12px; border-radius: 12px; }
      hr { border: 0; border-top: 1px solid #e5e7eb; margin: 18px 0; }
    </style>
  </head>
  <body>
    <h1>PM Dashboard</h1>
    <div class="muted">Server-rendered on Cloudflare Workers. Data source: <span class="pill">mock-feedback.json</span></div>

    <section>
      <h2>PM Insights</h2>
      ${aiError ? `<div class="error"><strong>AI insights unavailable.</strong> ${escapeHtml(aiError)}. Showing heuristic fallback insights.</div>` : ""}
      <div class="grid" style="grid-template-columns: 1fr;">
        ${brief.insights.length
						? brief.insights
							.map(
								(insight) => `
        <div class="card">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:12px;">
            <h3 style="margin:0;">${escapeHtml(insight.title)}</h3>
            <span class="pill" style="${priorityBadgeStyle(insight.priority)}">${escapeHtml(insight.priority)}</span>
          </div>
          <div class="muted" style="margin-top:6px;"><strong>Urgency:</strong> ${escapeHtml(insight.urgency)}</div>
          <div style="margin-top:10px;"><strong>Impact:</strong> ${escapeHtml(insight.impact)}</div>
          <div style="margin-top:10px;"><strong>Evidence:</strong> ${escapeHtml(insight.evidence)}</div>
          <div style="margin-top:10px;"><strong>Recommended action:</strong> ${escapeHtml(insight.recommended_action)}</div>
        </div>
        `
							)
							.join("")
						: `<div class="card"><div class="muted">No insights</div></div>`}
      </div>
    </section>

    <hr />

    <section>
      <h2>Feedback Dashboard</h2>
      <div><strong>Total feedback count:</strong> ${totalCount}</div>
      <div class="card" style="margin-top: 10px;">
        <canvas id="sourceChart" height="120"></canvas>
      </div>
    </section>

    <hr />

    <section>
      <h2>Raw Feedback (Validation)</h2>
      <div class="muted">Use this to verify exactly what the model saw.</div>
      <table>
        <thead>
          <tr>
            <th style="width: 180px;">Source</th>
            <th>Content</th>
          </tr>
        </thead>
        <tbody>
          ${feedback
            .map(
              (f: any) => `
            <tr>
              <td>${escapeHtml(f.source)}</td>
              <td>${escapeHtml(f.content)}</td>
            </tr>
          `
            )
            .join("")}
        </tbody>
      </table>
    </section>

    <script>
      const ctx = document.getElementById("sourceChart").getContext("2d");
      new Chart(ctx, {
        type: "bar",
        data: {
          labels: ${JSON.stringify(sources)},
          datasets: [{
            label: "Feedback count by source",
            data: ${JSON.stringify(sourceValues)},
            backgroundColor: "rgba(59, 130, 246, 0.35)",
            borderColor: "rgba(59, 130, 246, 0.9)",
            borderWidth: 1
          }]
        },
        options: {
          responsive: true,
          plugins: {
            legend: { display: true }
          },
          scales: {
            y: { beginAtZero: true, ticks: { precision: 0 } }
          }
        }
      });
    </script>
  </body>
</html>
      `.trim();

      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        }
      });
    }

    return new Response("SignalFlow running. Go to /dashboard to view the PM dashboard.");
  }
};
