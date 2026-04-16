import defaultTriggers from '../triggers.json';

// Random animal emojis for attention-grabbing messages
const ANIMAL_EMOJIS = [
	'🦎', '🐸', '🦊', '🐼', '🐨', '🦁', '🐯', '🐻', '🐙', '🦑',
	'🦈', '🐬', '🐳', '🦩', '🦜', '🦚', '🦋', '🐝', '🐞', '🦂',
	'🐢', '🐍', '🦕', '🦖', '🐊', '🦧', '🦥', '🦦', '🦔', '🐿️'
];

function getRandomAnimalEmoji() {
	return ANIMAL_EMOJIS[Math.floor(Math.random() * ANIMAL_EMOJIS.length)];
}

async function getTriggers(env) {
	try {
        if (!env.TRIGGERS_KV) {
            console.warn("TRIGGERS_KV binding is missing. Falling back to default.");
            return defaultTriggers;
        }
		let triggers = await env.TRIGGERS_KV.get("triggers", "json");
		if (!triggers) {
			console.log("No triggers in KV, initializing with defaultTriggers.");
			await env.TRIGGERS_KV.put("triggers", JSON.stringify(defaultTriggers));
			return defaultTriggers;
		}
		return triggers;
	} catch (e) {
		console.error("Error reading from KV:", e);
		return defaultTriggers;
	}
}

function checkAuth(request, env) {
	const authHeader = request.headers.get('Authorization');
	if (!authHeader) return false;
	const match = authHeader.match(/^Basic\s+(.*)$/);
	if (!match) return false;
	const credentials = atob(match[1]).split(':');
	const username = credentials[0];
	const password = credentials.slice(1).join(':');
	return username === env.ADMIN_USERNAME && password === env.ADMIN_PASSWORD;
}

const unauthResponse = () => new Response('Unauthorized', {
	status: 401,
	headers: {
		'WWW-Authenticate': 'Basic realm="Admin Access"'
	}
});

const adminUI = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Slack Trigger Bot Admin</title>
    <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-50 text-gray-800 p-8">
    <div class="max-w-6xl mx-auto">
        <div class="flex justify-between items-center mb-6">
            <h1 class="text-3xl font-bold text-gray-900">Trigger Rules Configuration</h1>
            <button id="saveBtn" class="bg-blue-600 hover:bg-blue-700 text-white font-bold py-2 px-4 rounded shadow">
                Save All Changes
            </button>
        </div>
        
        <div id="status" class="hidden mb-4 p-4 rounded text-sm font-semibold"></div>

        <div id="triggers-container" class="space-y-4">
            <!-- Triggers will be loaded here -->
        </div>

        <button id="addBtn" class="mt-6 bg-green-600 hover:bg-green-700 text-white font-bold py-2 px-4 rounded shadow flex items-center">
            <svg class="w-5 h-5 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 6v6m0 0v6m0-6h6m-6 0H6"></path></svg>
            Add New Trigger
        </button>
    </div>

    <script>
        let currentTriggers = [];

        async function loadTriggers() {
            try {
                const res = await fetch('/admin/api/triggers');
                if (res.ok) {
                    currentTriggers = await res.json();
                    render();
                } else if (res.status === 401) {
                    window.location.reload(); 
                } else {
                    showStatus('Failed to load triggers.', 'error');
                }
            } catch (err) {
                showStatus('Error connecting to server.', 'error');
            }
        }

        function render() {
            const container = document.getElementById('triggers-container');
            container.innerHTML = '';
            
            if (currentTriggers.length === 0) {
                container.innerHTML = '<div class="text-gray-500 italic p-4 bg-white rounded shadow text-center">No triggers configured yet.</div>';
                return;
            }

            currentTriggers.forEach((trigger, index) => {
                const excludeUsersStr = (trigger.excludeUsers || []).join(', ');
                const channelsStr = (trigger.channels || []).join(', ');

                const card = document.createElement('div');
                card.className = 'bg-white p-6 rounded-lg shadow-sm border border-gray-200';
                
                let html = '<div class="flex justify-between items-start mb-4">';
                html += '<h3 class="text-lg font-semibold text-gray-700">Trigger #' + (index + 1) + '</h3>';
                html += '<button onclick="removeTrigger(' + index + ')" class="text-red-500 hover:text-red-700">';
                html += '<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>';
                html += '</button></div>';

                html += '<div class="grid grid-cols-1 md:grid-cols-2 gap-4 auto-rows-min"><div class="space-y-4"><div>';
                html += '<label class="block text-sm font-medium text-gray-700 mb-1">Pattern</label>';
                html += '<input type="text" class="w-full border-gray-300 rounded border p-2 text-sm focus:ring-blue-500 focus:border-blue-500" value="';
                html += escapeHtml(trigger.pattern || '') + '" onchange="updateTrigger(' + index + ', \\'pattern\\', this.value)"></div>';

                html += '<div class="flex items-center space-x-6"><label class="flex items-center space-x-2">';
                html += '<input type="checkbox" class="rounded text-blue-600 border-gray-300" ' + (trigger.regex ? 'checked' : '') + ' onchange="updateTrigger(' + index + ', \\'regex\\', this.checked)">';
                html += '<span class="text-sm text-gray-700">Is Regex</span></label>';

                html += '<label class="flex items-center space-x-2"><input type="checkbox" class="rounded text-blue-600 border-gray-300" ' + (trigger.triggerOnThreads !== false ? 'checked' : '') + ' onchange="updateTrigger(' + index + ', \\'triggerOnThreads\\', this.checked)">';
                html += '<span class="text-sm text-gray-700">Allow in Threads</span></label></div>';

                html += '<div class="flex space-x-4"><div class="flex-1"><label class="block text-sm font-medium text-gray-700 mb-1">Type</label>';
                html += '<select class="w-full border-gray-300 rounded border p-2 text-sm" onchange="updateTrigger(' + index + ', \\'type\\', this.value)">';
                html += '<option value="permanent" ' + (trigger.type === 'permanent' ? 'selected' : '') + '>Permanent</option>';
                html += '<option value="temporary" ' + (trigger.type === 'temporary' ? 'selected' : '') + '>Temporary</option></select></div>';

                html += '<div class="flex-1 ' + (trigger.type !== 'temporary' ? 'opacity-50 pointer-events-none' : '') + '">';
                html += '<label class="block text-sm font-medium text-gray-700 mb-1">Delete Delay (ms)</label>';
                html += '<input type="number" class="w-full border-gray-300 rounded border p-2 text-sm" value="' + (trigger.delay || 15000) + '" onchange="updateTrigger(' + index + ', \\'delay\\', parseInt(this.value))"></div></div></div>';

                html += '<div class="space-y-4"><div><label class="block text-sm font-medium text-gray-700 mb-1">Response Message</label>';
                html += '<textarea class="w-full border-gray-300 rounded border p-2 text-sm h-32 focus:ring-blue-500 focus:border-blue-500" onchange="updateTrigger(' + index + ', \\'response\\', this.value)">';
                html += escapeHtml(trigger.response || '') + '</textarea></div></div>';

                html += '<div class="col-span-1 md:col-span-2 grid grid-cols-1 md:grid-cols-3 gap-4"><div><label class="block text-sm font-medium text-gray-700 mb-1">Target Channel ID (Optional)</label>';
                html += '<input type="text" class="w-full border-gray-300 rounded border p-2 text-sm" placeholder="e.g. C04UNFHCJFM" value="' + escapeHtml(trigger.targetChannel || '') + '" onchange="updateTrigger(' + index + ', \\'targetChannel\\', this.value)"></div>';

                html += '<div><label class="block text-sm font-medium text-gray-700 mb-1">Listen Channels (Comma separated)</label>';
                html += '<input type="text" class="w-full border-gray-300 rounded border p-2 text-sm" placeholder="e.g. C07ST4FCD9C" value="' + escapeHtml(channelsStr) + '" onchange="updateArray(' + index + ', \\'channels\\', this.value)"></div>';

                html += '<div><label class="block text-sm font-medium text-gray-700 mb-1">Exclude Users (Comma separated)</label>';
                html += '<input type="text" class="w-full border-gray-300 rounded border p-2 text-sm" placeholder="e.g. U07TUAHD3A7" value="' + escapeHtml(excludeUsersStr) + '" onchange="updateArray(' + index + ', \\'excludeUsers\\', this.value)"></div></div></div>';

                card.innerHTML = html;
                container.appendChild(card);
            });
        }

        window.updateTrigger = function(index, field, value) {
            currentTriggers[index][field] = value;
            if (field === 'type') render(); // re-render to update disabled states
        };

        window.updateArray = function(index, field, valueStr) {
            const arr = valueStr.split(',').map(s => s.trim()).filter(s => s);
            if (arr.length > 0) {
                currentTriggers[index][field] = arr;
            } else {
                delete currentTriggers[index][field];
            }
        };

        window.removeTrigger = function(index) {
            if (confirm('Find you want to remove this trigger?')) {
                currentTriggers.splice(index, 1);
                render();
            }
        };

        document.getElementById('addBtn').addEventListener('click', () => {
            currentTriggers.push({
                pattern: "",
                regex: false,
                response: "",
                type: "permanent",
                triggerOnThreads: true
            });
            render();
            // Scroll to bottom
            window.scrollTo(0, document.body.scrollHeight);
        });

        document.getElementById('saveBtn').addEventListener('click', async () => {
            const btn = document.getElementById('saveBtn');
            btn.textContent = 'Saving...';
            btn.disabled = true;
            
            try {
                const res = await fetch('/admin/api/triggers', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(currentTriggers)
                });
                
                if (res.ok) {
                    showStatus('Triggers saved successfully!', 'success');
                } else {
                    showStatus('Failed to save triggers.', 'error');
                }
            } catch (err) {
                showStatus('Network error while saving.', 'error');
            } finally {
                btn.textContent = 'Save All Changes';
                btn.disabled = false;
            }
        });

        function showStatus(message, type) {
            const statusEl = document.getElementById('status');
            statusEl.textContent = message;
            statusEl.className = 'mb-4 p-4 rounded text-sm font-semibold ' + (type === 'success' ? 'bg-green-100 text-green-800 border border-green-300' : 'bg-red-100 text-red-800 border border-red-300');
            statusEl.style.display = 'block';
            setTimeout(() => {
                statusEl.style.display = 'none';
            }, 5000);
        }

        function escapeHtml(unsafe) {
            if (!unsafe) return '';
            return unsafe
                .toString()
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#039;");
        }

        // Init
        loadTriggers();
    </script>
</body>
</html>`;

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		// ===== ADMIN UI ROUTING =====
		if (url.pathname.startsWith("/admin")) {
			// Require Auth
			if (!checkAuth(request, env)) {
				return unauthResponse();
			}

			if (url.pathname === "/admin") {
				return new Response(adminUI, {
					headers: { "Content-Type": "text/html;charset=UTF-8" }
				});
			}

			if (url.pathname === "/admin/api/triggers" && request.method === "GET") {
				const triggers = await getTriggers(env);
				return new Response(JSON.stringify(triggers), {
					headers: { "Content-Type": "application/json" }
				});
			}

			if (url.pathname === "/admin/api/triggers" && request.method === "POST") {
				try {
					const newTriggers = await request.json();
                    if (env.TRIGGERS_KV) {
					    await env.TRIGGERS_KV.put("triggers", JSON.stringify(newTriggers));
					    return new Response(JSON.stringify({ success: true }), {
					    	headers: { "Content-Type": "application/json" }
					    });
                    } else {
                        return new Response(JSON.stringify({ error: "Missing KV binding" }), {
                            status: 500,
                            headers: { "Content-Type": "application/json" }
                        });
                    }
				} catch (err) {
					return new Response(JSON.stringify({ error: "Invalid data" }), {
						status: 400,
						headers: { "Content-Type": "application/json" }
					});
				}
			}

			return new Response("Not found", { status: 404 });
		}
		// ===== END ADMIN UI ROUTING =====


		console.log("=== NEW REQUEST ===");
		console.log("[Request] Method: " + request.method);
		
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
		console.log("[Event] Type: " + json.type);

		// 2. Handle URL Verification (Challenge)
		if (json.type === "url_verification") {
			console.log("[Event] URL Verification challenge received");
			console.log("[Event] Challenge: " + json.challenge);
			return new Response(JSON.stringify({ challenge: json.challenge }), {
				headers: { "Content-Type": "application/json" },
			});
		}

		// 3. Handle Events
		if (json.type === "event_callback") {
			const event = json.event;
			console.log("[Event] Event type: " + event.type);

			// Handle message events, but ignore bot messages to avoid loops
			if (event.type === "message" && !event.bot_id && event.text) {
				const text = event.text;
				const channel = event.channel;
				const userId = event.user;
				const isThreadMessage = !!event.thread_ts;
				const threadTs = event.thread_ts || event.ts; // Use existing thread or create new one
				
				console.log("[Message] Channel: " + channel);
				console.log("[Message] User: " + userId);
				console.log("[Message] Is thread: " + isThreadMessage);
				console.log("[Message] Thread TS: " + threadTs);
				console.log("[Message] Text: " + text);

                // GET current triggers from KV
				const triggers = await getTriggers(env);

				let triggerFound = false;
				for (const trigger of triggers) {
					// Check if user is excluded from this trigger
					if (trigger.excludeUsers && trigger.excludeUsers.length > 0) {
						if (trigger.excludeUsers.includes(userId)) {
							console.log("[Trigger] Skipping '" + trigger.pattern + "' - user " + userId + " is excluded");
							continue;
						}
					}
					
					// Check if trigger should only work on channel messages (not threads)
					if (trigger.triggerOnThreads === false && isThreadMessage) {
						console.log("[Trigger] Skipping '" + trigger.pattern + "' - thread messages disabled for this trigger");
						continue;
					}
					
					// Check channel scope if defined
					if (trigger.channels && trigger.channels.length > 0) {
						if (!trigger.channels.includes(channel)) {
							console.log("[Trigger] Skipping '" + trigger.pattern + "' - channel not in scope");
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
						console.log("[Match] ✅ Trigger '" + trigger.pattern + "' matched!");
						console.log("[Match] Responding to channel: " + channel);
						console.log("[Match] Thread TS: " + threadTs);
						console.log("[Match] Response: " + trigger.response);
						ctx.waitUntil(handleTrigger(trigger, channel, threadTs, event, env));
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

async function handleTrigger(trigger, channel, threadTs, event, env) {
	// Determine where to send the message to.
	const responseChannel = trigger.targetChannel || channel;
	const useThread = !trigger.targetChannel; // Only use thread if responding in same channel
	
	console.log("[API] Posting message to channel " + responseChannel + "...");
	console.log("[API] Thread TS: " + (useThread ? threadTs : 'N/A (cross-channel)'));
	console.log("[API] Message text: " + trigger.response);
	
	// Build the message text
	let messageText = trigger.response;
	
	// Replace {animal} placeholder with a random animal emoji if enabled
	if (trigger.randomAnimalEmoji) {
		messageText = messageText.replace(/\{animal\}/g, getRandomAnimalEmoji);
		console.log("[API] Random animal emoji applied to message");
	}
	
	// If sending to a different channel and includeLink is true, add a link to the original message
	if (trigger.targetChannel && trigger.includeLink) {
		// Slack message permalink format: https://slack.com/archives/{channel}/p{ts without dot}
		const originalTs = event.ts.replace('.', '');
		const messageLink = "https://slack.com/archives/" + channel + "/p" + originalTs;
		messageText = trigger.response + "\n\n<" + messageLink + "|View original message>";
		console.log("[API] Including link to original message: " + messageLink);
	}
	
	const postBody = {
		channel: responseChannel,
		text: messageText,
	};
	
	// Only add thread_ts if responding in same channel
	if (useThread) {
		postBody.thread_ts = threadTs;
	}
	
	const response = await fetch("https://slack.com/api/chat.postMessage", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: "Bearer " + env.SLACK_BOT_TOKEN,
		},
		body: JSON.stringify(postBody),
	});

	const result = await response.json();
	console.log("[API] Response status: " + response.status);
	console.log("[API] Response ok: " + result.ok);
	
	if (!result.ok) {
		console.error("[API] ❌ postMessage Error: " + result.error);
		return;
	}
	
	console.log("[API] ✅ Message posted successfully (ts: " + result.ts + ")");

	if (trigger.type === "temporary") {
		const ts = result.ts;
		const delay = trigger.delay || 5000;
		console.log("[Temporary] Will delete message in " + delay + "ms");

		await new Promise((resolve) => setTimeout(resolve, delay));

		console.log("[API] Deleting temporary message...");
		const deleteResponse = await fetch("https://slack.com/api/chat.delete", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer " + env.SLACK_BOT_TOKEN,
			},
			body: JSON.stringify({
				channel: responseChannel,
				ts: ts,
			}),
		});
		
		const deleteResult = await deleteResponse.json();
		if (deleteResult.ok) {
			console.log("[API] ✅ Temporary message deleted");
		} else {
			console.error("[API] ❌ Delete failed: " + deleteResult.error);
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
		console.error("[Auth] ❌ Request older than 5 minutes (" + (now - requestTimestamp) + "s old)");
		return false;
	}

	// 2. Prepare the base string
	const sigBaseString = "v0:" + timestamp + ":" + body;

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
