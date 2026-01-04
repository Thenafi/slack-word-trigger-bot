import triggers from '../triggers.json';

export default {
	async fetch(request, env, ctx) {
		console.log("=== NEW REQUEST ===");
		console.log(`[Request] Method: ${request.method}`);
		
		if (request.method !== "POST") {
			console.warn("[Request] Rejected: Method not allowed");
			return new Response("Method not allowed", { status: 405 });
		}

		const body = await request.text();
		const timestamp = request.headers.get("X-Slack-Request-Timestamp");
		const signature = request.headers.get("X-Slack-Signature");

		// 1. Verify Slack Signature
		const valid = await verifySignature(timestamp, body, signature, env.SLACK_SIGNING_SECRET);
		if (!valid) {
			return new Response("Invalid signature", { status: 403 });
		}

		const json = JSON.parse(body);
		console.log(`[Event] Type: ${json.type}`);

		// 2. Handle URL Verification (Challenge)
		if (json.type === "url_verification") {
			console.log("[Event] URL Verification challenge received");
			console.log(`[Event] Challenge: ${json.challenge}`);
			return new Response(JSON.stringify({ challenge: json.challenge }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// 3. Handle Events
		if (json.type === "event_callback") {
			const event = json.event;
			console.log(`[Event] Event type: ${event.type}`);

			// Handle message events, but ignore bot messages to avoid loops
			if (event.type === "message" && !event.bot_id && event.text) {
				const text = event.text;
				const channel = event.channel;
				const isThreadMessage = !!event.thread_ts;
				const threadTs = event.thread_ts || event.ts; // Use existing thread or create new one
				
				console.log(`[Message] Channel: ${channel}`);
				console.log(`[Message] Is thread: ${isThreadMessage}`);
				console.log(`[Message] Thread TS: ${threadTs}`);
				console.log(`[Message] Text: "${text}"`);

				let triggerFound = false;
				for (const trigger of triggers) {
					// Check if trigger should only work on channel messages (not threads)
					if (trigger.triggerOnThreads === false && isThreadMessage) {
						console.log(`[Trigger] Skipping "${trigger.pattern}" - thread messages disabled for this trigger`);
						continue;
					}
					
					// Check channel scope if defined
					if (trigger.channels && trigger.channels.length > 0) {
						if (!trigger.channels.includes(channel)) {
							console.log(`[Trigger] Skipping "${trigger.pattern}" - channel not in scope`);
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
						console.log(`[Match] ✅ Trigger "${trigger.pattern}" matched!`);
						console.log(`[Match] Responding to channel: ${channel}`);
						console.log(`[Match] Thread TS: ${threadTs}`);
						console.log(`[Match] Response: "${trigger.response}"`);
						ctx.waitUntil(handleTrigger(trigger, channel, threadTs, env));
						triggerFound = true;
						break;
					}
				}
				
				if (!triggerFound) {
					console.log("[Match] No triggers matched this message");
				}
			} else if (event.bot_id) {
				console.log("[Message] Ignoring bot message to avoid loops");
			}
		}

		console.log("[Response] Returning OK");
		return new Response("OK", { status: 200 });
	},
};

async function handleTrigger(trigger, channel, threadTs, env) {
	console.log(`[API] Posting message to channel ${channel}...`);
	console.log(`[API] Thread TS: ${threadTs}`);
	console.log(`[API] Message text: "${trigger.response}"`);
	
	const response = await fetch("https://slack.com/api/chat.postMessage", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
		},
		body: JSON.stringify({
			channel: channel,
			thread_ts: threadTs, // Reply in thread
			text: trigger.response,
		}),
	});

	const result = await response.json();
	console.log(`[API] Response status: ${response.status}`);
	console.log(`[API] Response ok: ${result.ok}`);
	
	if (!result.ok) {
		console.error(`[API] ❌ postMessage Error: ${result.error}`);
		return;
	}
	
	console.log(`[API] ✅ Message posted successfully (ts: ${result.ts})`);

	if (trigger.type === "temporary") {
		const ts = result.ts;
		const delay = trigger.delay || 5000;
		console.log(`[Temporary] Will delete message in ${delay}ms`);

		await new Promise((resolve) => setTimeout(resolve, delay));

		console.log(`[API] Deleting temporary message...`);
		const deleteResponse = await fetch("https://slack.com/api/chat.delete", {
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
		
		const deleteResult = await deleteResponse.json();
		if (deleteResult.ok) {
			console.log(`[API] ✅ Temporary message deleted`);
		} else {
			console.error(`[API] ❌ Delete failed: ${deleteResult.error}`);
		}
	}
}

async function verifySignature(timestamp, body, signature, secret) {
	if (!timestamp || !signature || !secret) {
		return false;
	}

	// 1. Replay attack protection
	const now = Math.floor(Date.now() / 1000);
	const fiveMinutesAgo = now - 60 * 5;
	const requestTimestamp = parseInt(timestamp);
	
	if (requestTimestamp < fiveMinutesAgo) {
		console.error(`[Auth] ❌ Request older than 5 minutes (${now - requestTimestamp}s old)`);
		return false;
	}

	// 2. Prepare the base string
	const sigBaseString = `v0:${timestamp}:${body}`;

	// 3. Import the key
	const enc = new TextEncoder();
	const key = await crypto.subtle.importKey(
		"raw",
		enc.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"]
	);

	// 4. Sign the base string
	const signatureBuffer = await crypto.subtle.sign(
		"HMAC",
		key,
		enc.encode(sigBaseString)
	);

	// 5. Convert to hex
	const computedSignature = Array.from(new Uint8Array(signatureBuffer))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");

	const signatureParts = signature.split("=");
	const actualSignature = signatureParts.length === 2 ? signatureParts[1] : signature;

	if (actualSignature !== computedSignature) {
		console.error("[Auth] ❌ Signature mismatch");
	}

	return actualSignature === computedSignature;
}
