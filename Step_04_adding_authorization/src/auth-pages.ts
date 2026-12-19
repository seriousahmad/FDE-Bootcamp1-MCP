/**
 * Browser pages the OAuth provider redirects to during connector sign-in.
 *
 * The provider sends the signed original authorize query (client_id,
 * redirect_uri, scope, state, PKCE challenge, sig, …) as the page's URL
 * query string. The pages must hand that exact string back — the `sig`
 * covers it — so both read `location.search` at runtime instead of having
 * the Worker interpolate anything server-side.
 */

const PAGE_CSS = `
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #f6f6f7; color: #18181b;
  }
  @media (prefers-color-scheme: dark) { body { background: #18181b; color: #f4f4f5; } }
  main {
    width: min(380px, calc(100vw - 48px)); padding: 28px;
    border-radius: 12px; background: #fff; box-shadow: 0 1px 3px rgb(0 0 0 / .12);
  }
  @media (prefers-color-scheme: dark) { main { background: #27272a; } }
  h1 { font-size: 20px; margin: 0 0 4px; }
  p.sub { margin: 0 0 20px; font-size: 14px; opacity: .7; }
  label { display: block; font-size: 13px; margin-bottom: 12px; }
  label span { display: block; margin-bottom: 4px; opacity: .8; }
  input {
    width: 100%; box-sizing: border-box; padding: 9px 10px; font: inherit;
    border: 1px solid #d4d4d8; border-radius: 8px; background: transparent; color: inherit;
  }
  @media (prefers-color-scheme: dark) { input { border-color: #52525b; } }
  button {
    width: 100%; padding: 10px; font: inherit; font-weight: 600; cursor: pointer;
    border: 0; border-radius: 8px; background: #2563eb; color: #fff;
  }
  button.link { background: none; color: #2563eb; font-weight: 500; padding: 6px 0; }
  @media (prefers-color-scheme: dark) { button.link { color: #60a5fa; } }
  button[disabled] { opacity: .6; cursor: progress; }
  #error { color: #dc2626; font-size: 13px; margin-top: 12px; }
  ul.scopes { margin: 8px 0 20px; padding-left: 20px; font-size: 14px; }
`;

export function htmlPage(title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
${body}
</body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

export function signInPage(): Response {
  return htmlPage(
    "Sign in",
    `<main>
  <h1 id="title">Sign in</h1>
  <p class="sub">to continue to the notes server</p>
  <form id="form">
    <label id="name-field" hidden><span>Name</span>
      <input id="name" name="name" autocomplete="name">
    </label>
    <label><span>Email</span>
      <input id="email" name="email" type="email" autocomplete="email" required>
    </label>
    <label><span>Password</span>
      <input id="password" name="password" type="password" autocomplete="current-password" required minlength="8">
    </label>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <p><button id="toggle" class="link" type="button">New here? Create an account</button></p>
  <p><a href="/request-access">Employee without an account? Request access</a></p>
  <p id="error" role="alert" hidden></p>
</main>
<script>
(() => {
  let mode = "signin";
  const form = document.getElementById("form");
  const title = document.getElementById("title");
  const nameField = document.getElementById("name-field");
  const nameInput = document.getElementById("name");
  const email = document.getElementById("email");
  const password = document.getElementById("password");
  const submit = document.getElementById("submit");
  const toggle = document.getElementById("toggle");
  const error = document.getElementById("error");

  toggle.addEventListener("click", () => {
    mode = mode === "signin" ? "signup" : "signin";
    const signup = mode === "signup";
    title.textContent = signup ? "Create an account" : "Sign in";
    nameField.hidden = !signup;
    nameInput.required = signup;
    email.autocomplete = signup ? "email" : "username";
    password.autocomplete = signup ? "new-password" : "current-password";
    submit.textContent = signup ? "Create account" : "Sign in";
    toggle.textContent = signup
      ? "Already have an account? Sign in"
      : "New here? Create an account";
    error.hidden = true;
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.hidden = true;
    submit.disabled = true;
    try {
      const signup = mode === "signup";
      const body = { email: email.value, password: password.value };
      if (signup) body.name = nameInput.value;
      const response = await fetch(
        signup ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email",
        {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        error.textContent = data.message || data.error || "Sign in failed. Try again.";
        error.hidden = false;
        return;
      }
      // Session cookie is set; resume the signed OAuth authorize request.
      location.replace("/api/auth/oauth2/authorize" + location.search);
    } catch {
      error.textContent = "Network error. Try again.";
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
})();
</script>`,
  );
}

export function consentPage(): Response {
  return htmlPage(
    "Authorize access",
    `<main>
  <h1>Authorize access</h1>
  <p class="sub"><strong id="client">An application</strong> wants to connect to the notes server and:</p>
  <ul class="scopes" id="scopes"></ul>
  <form id="form">
    <button id="allow" type="submit">Allow</button>
  </form>
  <p><button id="deny" class="link" type="button">Deny</button></p>
  <p id="error" role="alert" hidden></p>
</main>
<script>
(() => {
  const query = location.search.slice(1);
  const params = new URLSearchParams(query);
  const error = document.getElementById("error");
  const allow = document.getElementById("allow");
  const deny = document.getElementById("deny");

  document.getElementById("client").textContent =
    params.get("client_id") || "An application";

  const scopeList = document.getElementById("scopes");
  const labels = {
    openid: "Confirm your identity",
    profile: "Read your basic profile",
    email: "Read your email address",
    offline_access: "Stay connected when you are away",
  };
  const scopes = (params.get("scope") || "").split(" ").filter(Boolean);
  for (const scope of scopes) {
    const item = document.createElement("li");
    item.textContent = labels[scope] || scope;
    scopeList.appendChild(item);
  }
  if (scopes.length === 0) scopeList.remove();

  async function decide(accept) {
    error.hidden = true;
    allow.disabled = true;
    deny.disabled = true;
    try {
      const response = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: query }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.url) {
        location.replace(data.url);
        return;
      }
      error.textContent = data.message || data.error_description || "Request failed. Try again.";
      error.hidden = false;
    } catch {
      error.textContent = "Network error. Try again.";
      error.hidden = false;
    } finally {
      allow.disabled = false;
      deny.disabled = false;
    }
  }

  document.getElementById("form").addEventListener("submit", (event) => {
    event.preventDefault();
    decide(true);
  });
  deny.addEventListener("click", () => decide(false));
})();
</script>`,
  );
}
