import { htmlPage } from "./auth-pages";

/** JSON for embedding inside an inline <script> without breaking out of it. */
function jsString(value: string): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/**
 * Employee access-request page: the employee names one of the company's admins,
 * who then receives a one-time approval link.
 */
export function requestAccessPage(): Response {
  return htmlPage(
    "Request employee access",
    `<main>
  <h1>Request employee access</h1>
  <p class="sub">Your company admin must approve this request before you can connect.</p>
  <form id="form">
    <label><span>Your name</span>
      <input id="name" name="name" autocomplete="name" required>
    </label>
    <label><span>Your work email</span>
      <input id="email" name="email" type="email" autocomplete="email" required>
    </label>
    <label><span>Password</span>
      <input id="password" name="password" type="password" autocomplete="new-password" required minlength="8">
    </label>
    <label><span>Company admin email</span>
      <input id="adminEmail" name="adminEmail" type="email" autocomplete="off" required>
    </label>
    <button id="submit" type="submit">Send approval request</button>
  </form>
  <p><a href="/sign-in">Already approved? Sign in</a></p>
  <p id="error" role="alert" hidden></p>
  <p id="ok" hidden></p>
</main>
<script>
(() => {
  const form = document.getElementById("form");
  const submit = document.getElementById("submit");
  const error = document.getElementById("error");
  const ok = document.getElementById("ok");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    error.hidden = true;
    ok.hidden = true;
    submit.disabled = true;
    try {
      const body = {
        name: document.getElementById("name").value,
        email: document.getElementById("email").value,
        password: document.getElementById("password").value,
        adminEmail: document.getElementById("adminEmail").value,
      };
      const response = await fetch("/request-access", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        error.textContent = data.message || "Request failed. Try again.";
        error.hidden = false;
        return;
      }
      form.hidden = true;
      ok.textContent = data.message || "Request sent. Ask your admin to approve it.";
      ok.hidden = false;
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

/** Admin approval page reached from the emailed one-time link. */
export function approvalPage(request: {
  name: string;
  email: string;
  adminEmail: string;
  createdAt: string;
}): Response {
  return htmlPage(
    "Approve employee access",
    `<main>
  <h1>Approve employee access</h1>
  <p class="sub">Request received ${request.createdAt}</p>
  <p><strong id="employee"></strong> wants to join your company on the notes server.</p>
  <form id="form">
    <button id="approve" type="submit">Approve</button>
  </form>
  <p><button id="reject" class="link" type="button">Reject</button></p>
  <p id="error" role="alert" hidden></p>
  <p id="ok" hidden></p>
</main>
<script>
(() => {
  const params = new URLSearchParams(location.search);
  const form = document.getElementById("form");
  const approve = document.getElementById("approve");
  const reject = document.getElementById("reject");
  const error = document.getElementById("error");
  const ok = document.getElementById("ok");
  document.getElementById("employee").textContent = ${jsString(
    `${request.name} <${request.email}>`,
  )};

  async function decide(decision) {
    error.hidden = true;
    ok.hidden = true;
    approve.disabled = true;
    reject.disabled = true;
    try {
      const response = await fetch("/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: params.get("token"), decision }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        error.textContent = data.message || "Request failed. Try again.";
        error.hidden = false;
        return;
      }
      document.getElementById("form").hidden = true;
      reject.hidden = true;
      ok.textContent =
        decision === "approve"
          ? "Approved. The employee can now sign in."
          : "Rejected. The employee cannot connect.";
      ok.hidden = false;
    } catch {
      error.textContent = "Network error. Try again.";
      error.hidden = false;
    } finally {
      approve.disabled = false;
      reject.disabled = false;
    }
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    decide("approve");
  });
  reject.addEventListener("click", () => decide("reject"));
})();
</script>`,
  );
}

/** Simple result page for an invalid or already-used approval link. */
export function approvalMessagePage(title: string, message: string): Response {
  return htmlPage(
    title,
    `<main>
  <h1>${title}</h1>
  <p class="sub">${message}</p>
  <p><a href="/sign-in">Go to sign in</a></p>
</main>`,
  );
}
