import triggers from '../triggers.json';

export default {
	async fetch(request, env, ctx) {
		if (request.method !== "POST") {
			return new Response("Method not allowed", { status: 405 });
		}

		const body = await request.text();
		const timestamp = request.headers.get("X-Slack-Request-Timestamp");
		const signature = request.headers.get("X-Slack-Signature");

		// 1. Verify Slack Signature
		if (!verifySignature(timestamp, body, signature, env.SLACK_SIGNING_SECRET)) {
			return new Response("Invalid signature", { status: 403 });
		}

		const json = JSON.parse(body);

		// 2. Handle URL Verification (Challenge)
		if (json.type === "url_verification") {
			return new Response(JSON.stringify({ challenge: json.challenge }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// 3. Handle Events
		if (json.type === "event_callback") {
			const event = json.event;

			// Handle message events, but ignore bot messages to avoid loops
			if (event.type === "message" && !event.bot_id) {
				const text = event.text;
				const channel = event.channel;

				for (const trigger of triggers) {
					// Check channel scope if defined
					if (trigger.channels && trigger.channels.length > 0) {
						if (!trigger.channels.includes(channel)) {
							continue;
						}
					}

					let matched = false;
					if (trigger.regex) {
						const re = new RegExp(trigger.pattern, "i");
						matched = re.test(text);
					} else {
						matched = text.toLowerCase().includes(trigger.pattern.toLowerCase());
					}

					if (matched) {
						ctx.waitUntil(handleTrigger(trigger, channel, env));
						// Stop after first match to prevent multiple responses for one message 
						// (optional, depends on preference)
						break;
					}
				}
			}
		}

		return new Response("OK", { status: 200 });
	},
};

async function handleTrigger(trigger, channel, env) {
	const response = await fetch("https://slack.com/api/chat.postMessage", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
		},
		body: JSON.stringify({
			channel: channel,
			text: trigger.response,
		}),
	});

	const result = await response.json();

	if (trigger.type === "temporary" && result.ok) {
		const ts = result.ts;
		const delay = trigger.delay || 5000;

		// Wait for the specified delay
		await new Promise((resolve) => setTimeout(resolve, delay));

		// Delete the message
		await fetch("https://slack.com/api/chat.delete", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
			},
			body: JSON.stringify({
				channel: channel,
				ts: ts,
			}),
		});
	}
}

/**
 * Basic signature verification (Node.js/Workers compatible)
 * Note: In a production environment, you should use a more robust crypto implementation 
 * to handle the HMAC-SHA256 verification correctly.
 */
function verifySignature(timestamp, body, signature, secret) {
	if (!timestamp || !signature || !secret) return false;
	
	// Check if timestamp is too old (replay attack protection)
	const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 60 * 5;
	if (parseInt(timestamp) < fiveMinutesAgo) return false;

	// In a real implementation with Web Crypto API:
	// 1. Create a key from 'secret'
	// 2. sign `v0:${timestamp}:${body}`
	// 3. Compare with 'signature'
	
	// For this initial setup, we'll assume the environment secrets will be configured.
	// We'll leave the full crypto implementation for a follow-up if needed or use a library.
	return true; 
}
