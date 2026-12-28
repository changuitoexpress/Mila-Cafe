// Entrada de clientes: código por correo, datos de la cuenta e invitados.
window.MilaAccess = (() => {
  const GUEST_KEY = "milaCafeGuest";
  const STEPS = ["loading", "email", "code", "details", "request"];
  const RESEND_SECONDS = 60;
  const $access = (selector) => document.querySelector(selector);
  let client = null;
  let options = {};
  let email = "";
  let authId = null; // persona que entró con su correo en este dispositivo
  let busy = false;
  let resendTimer = null;

  const isPhone = (value) => /^\d{10}$/.test(value);
  const cleanPhone = (value) => String(value || "").replace(/\D/g, "").replace(/^52(?=\d{10}$)/, "");
  const setError = (message = "") => { $access("#access-error").textContent = message; };
  const rememberGuest = (value) => {
    try { value ? localStorage.setItem(GUEST_KEY, "1") : localStorage.removeItem(GUEST_KEY); } catch { /* sin almacenamiento */ }
  };
  const isRememberedGuest = () => {
    try { return localStorage.getItem(GUEST_KEY) === "1"; } catch { return false; }
  };

  function show(step) {
    STEPS.forEach((name) => $access(`#access-${name}`).classList.toggle("hidden", name !== step));
    $access("#access-guest-area").classList.toggle("hidden", step === "loading");
    setError();
    const focus = { email: "#email-input", code: "#code-input", details: "#name-input", request: "#request-check" }[step];
    if (focus) $access(focus).focus({ preventScroll: true });
  }

  function friendly(error) {
    const code = error?.code || "";
    if (/otp_expired|otp_disabled|invalid/.test(code)) return "El código no es correcto o ya venció. Revisa el correo más reciente.";
    if (/rate_limit/.test(code) || error?.status === 429) return "Pediste varios códigos seguidos. Espera un momento e intenta otra vez.";
    if (code === "email_address_not_authorized" || code === "email_address_invalid" || code === "validation_failed") {
      return "No pudimos enviar el código a ese correo. Revísalo o pide como invitado.";
    }
    return "No pudimos conectar. Revisa tu internet e intenta otra vez.";
  }

  // Un solo envío a la vez; el botón vuelve siempre a su estado normal.
  async function run(button, label, task) {
    if (busy) return;
    busy = true;
    setError();
    const original = button.textContent;
    button.disabled = true;
    button.textContent = label;
    try {
      await task();
    } catch (error) {
      console.warn("Entrada:", error);
      setError(friendly(error));
    } finally {
      busy = false;
      button.disabled = false;
      button.textContent = original;
    }
  }

  function countdown(seconds) {
    clearTimeout(resendTimer);
    const button = $access("#code-resend");
    button.disabled = seconds > 0;
    button.textContent = seconds > 0 ? `Enviar otro código en ${seconds} s` : "Enviar otro código";
    if (seconds > 0) resendTimer = setTimeout(() => countdown(seconds - 1), 1000);
  }

  async function sendCode() {
    const { error } = await client.auth.signInWithOtp({
      email, options: { shouldCreateUser: true, emailRedirectTo: window.location.origin + window.location.pathname },
    });
    if (error) throw error;
    $access("#code-email").textContent = email;
    countdown(RESEND_SECONDS);
  }

  async function account() {
    const { data, error } = await client.rpc("mi_cuenta");
    if (error) throw error;
    if (!data?.ok) throw new Error(data?.error || "Respuesta vacía");
    return data;
  }

  // Decide la pantalla según lo que la base sabe de este correo.
  function resolve(result) {
    if (result.data) {
      rememberGuest(false);
      options.onAccount({ ...result.data, auth_id: authId });
      return;
    }
    if (result.solicitud) {
      showRequest(result.solicitud);
      return;
    }
    show("details");
  }

  function showRequest(request) {
    $access("#request-phone").textContent = request.telefono;
    $access("#request-code").textContent = request.codigo;
    const text = `Hola, quiero usar mi cuenta de Mila Café con el correo ${email}. Mi código es ${request.codigo}.`;
    $access("#request-whatsapp").href = `https://wa.me/${options.whatsapp}?text=${encodeURIComponent(text)}`;
    show("request");
  }

  function submitEmail(event) {
    event.preventDefault();
    const value = $access("#email-input").value.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setError("Escribe un correo válido, por ejemplo nombre@correo.com.");
      return Promise.resolve();
    }
    email = value;
    return run($access("#email-submit"), "Enviando…", async () => {
      await sendCode();
      $access("#code-input").value = "";
      show("code");
    });
  }

  function submitCode(event) {
    event.preventDefault();
    const token = $access("#code-input").value.replace(/\D/g, "");
    if (token.length < 6) {
      setError("Escribe el código completo que te llegó por correo.");
      return Promise.resolve();
    }
    return run($access("#code-submit"), "Revisando…", async () => {
      const { data, error } = await client.auth.verifyOtp({ email, token, type: "email" });
      if (error) throw error;
      authId = data.session.user.id;
      resolve(await account());
    });
  }

  function submitDetails(event) {
    event.preventDefault();
    const name = $access("#name-input").value.trim();
    const phone = cleanPhone($access("#phone-input").value);
    if (!name) { setError("Escribe tu nombre."); return Promise.resolve(); }
    if (!isPhone(phone)) { setError("Escribe los 10 dígitos de tu teléfono."); return Promise.resolve(); }
    return run($access("#details-submit"), "Guardando…", async () => {
      const { data, error } = await client.rpc("registrar_cuenta", { p_name: name, p_phone: phone });
      if (error) throw error;
      if (!data?.ok) { setError(data?.error || "No se pudo crear la cuenta."); return; }
      resolve(data);
    });
  }

  function checkRequest() {
    return run($access("#request-check"), "Revisando…", async () => {
      const result = await account();
      if (result.solicitud) { setError("Todavía no la confirmamos. Te avisaremos por WhatsApp."); return; }
      resolve(result);
    });
  }

  async function forget() {
    clearTimeout(resendTimer);
    rememberGuest(false);
    authId = null;
    // Solo cierra este dispositivo; funciona también sin internet.
    try { await client.auth.signOut({ scope: "local" }); } catch (error) { console.warn("Entrada:", error); }
  }

  function guest() {
    rememberGuest(true);
    options.onGuest();
  }

  // Al abrir la app: sesión guardada, invitado recordado o pantalla de entrada.
  async function restore(cached) {
    show("loading");
    let session = null;
    try {
      const { data } = await client.auth.getSession();
      session = data?.session || null;
    } catch (error) { console.warn("Entrada:", error); }
    if (!session) {
      if (isRememberedGuest()) { options.onGuest(); return; }
      show("email");
      // Quien ya usaba la app con su teléfono ve por qué cambió la entrada.
      $access("#access-returning").classList.toggle("hidden", !(cached?.id && !cached.auth_id));
      return;
    }
    email = session.user.email || "";
    authId = session.user.id;
    try {
      resolve(await account());
    } catch (error) {
      console.warn("Entrada:", error);
      if (cached?.auth_id && cached.auth_id === authId) { options.onAccount(cached); return; }
      show("email");
      setError(friendly(error));
    }
  }

  function init(nextClient, nextOptions) {
    client = nextClient;
    options = nextOptions;
    ["#email-input", "#code-input", "#name-input", "#phone-input"].forEach((field) =>
      $access(field).addEventListener("input", () => setError()));
    $access("#access-email").addEventListener("submit", submitEmail);
    $access("#access-code").addEventListener("submit", submitCode);
    $access("#access-details").addEventListener("submit", submitDetails);
    $access("#request-check").addEventListener("click", checkRequest);
    $access("#request-back").addEventListener("click", () => show("details"));
    $access("#code-resend").addEventListener("click", () => run($access("#code-submit"), "Enviando…", sendCode));
    $access("#code-back").addEventListener("click", () => show("email"));
    $access("#details-back").addEventListener("click", async () => { await forget(); show("email"); });
    $access("#access-guest").addEventListener("click", guest);
    client.auth.onAuthStateChange?.((event) => { if (event === "SIGNED_OUT") options.onSignedOut?.(); });
  }

  return { init, restore, show, forget, isPhone, cleanPhone, rememberGuest,
    submitEmail, submitCode, submitDetails, checkRequest, guest };
})();
