const SUPABASE_URL = "https://jspmxmaeaswnumxyetcu.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_M_cDBeTCWqnii7cvT0y6bQ_C4lsVijO";
const SESSION_STORAGE_KEY = "milaCafeSession";
const supabaseDashboardClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

let allOrders = [];
let profileMap = new Map();
let productMap = new Map();
let orderItemsMap = new Map();
let dashboardLoading = false;
let adminId = null;
let adminPin = null; // solo en memoria: nunca se guarda en el navegador
let alertsInitialized = false;
let seenOrderIds = new Set();
let realtimeChannel = null;
let realtimeState = "Conectando en tiempo real";
let reconnectTimer = null;
let audioContext = null;

const $ = (selector) => document.querySelector(selector);
const money = (value) => Number(value || 0).toFixed(2);

function getSession() {
  try {
    const saved = localStorage.getItem(SESSION_STORAGE_KEY);
    return saved ? JSON.parse(saved) : null;
  } catch {
    return null;
  }
}

// Llama a una función admin_* de Supabase. Siempre envía el id y el PIN del
// administrador. Si el PIN falla, se borra y se vuelve a pedir.
async function adminRpc(name, params = {}) {
  const { data, error } = await supabaseDashboardClient.rpc(name, {
    p_admin_id: adminId,
    p_pin: adminPin,
    ...params,
  });
  if (error) throw new Error(error.message);
  if (data && data.ok === false) {
    if (/PIN|intentos|autorizado/i.test(data.error || "")) requirePin(data.error);
    throw new Error(data.error || "Supabase rechazó la operación");
  }
  return data ? data.data : null;
}

function requirePin(message) {
  adminPin = null;
  $("#dashboard-content").classList.add("hidden");
  $("#dashboard-access").classList.remove("hidden");
  $("#pin-form").classList.remove("hidden");
  $("#dashboard-access-message").textContent = "Escribe tu PIN de administrador para continuar.";
  $("#pin-error").textContent = message || "";
  $("#admin-pin").value = "";
  $("#admin-pin").focus();
}

function setAccessMessage(message) {
  $("#dashboard-access-message").textContent = message;
}

function showTab(name) {
  document.querySelectorAll(".admin-tab").forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".admin-tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `tab-${name}`);
  });
  if (name === "productos" && typeof loadAdminProducts === "function") loadAdminProducts();
  if (name === "tienda" && typeof loadStoreSettings === "function") loadStoreSettings();
}

function updateAlertsStatus() {
  const sound = audioContext?.state === "running" ? "Sonido activo" : "Activa el sonido con un toque";
  const notifications = !("Notification" in window)
    ? "notificaciones no disponibles"
    : Notification.permission === "granted"
      ? "notificaciones permitidas"
      : Notification.permission === "denied"
        ? "notificaciones bloqueadas en el navegador"
        : "notificaciones sin permiso";
  $("#alerts-status").textContent = `${realtimeState} · ${sound} · ${notifications}.`;
  $("#enable-order-sound").classList.toggle("hidden", audioContext?.state === "running");
  $("#enable-order-notifications").classList.toggle(
    "hidden",
    !("Notification" in window) || Notification.permission !== "default"
  );
}

function playNewOrderSound() {
  if (audioContext?.state !== "running") return;
  for (let index = 0; index < 3; index += 1) {
    const start = audioContext.currentTime + index * 0.22;
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 660 + index * 110;
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.exponentialRampToValueAtTime(0.22, start + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.18);
    oscillator.connect(gain).connect(audioContext.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.2);
  }
}

function announceNewOrder(order) {
  const id = String(order?.id || "");
  if (!id || seenOrderIds.has(id)) return;
  seenOrderIds.add(id);
  playNewOrderSound();
  $("#dashboard-feedback").textContent = `Nuevo pedido #${id.slice(0, 8)}.`;
  if ("Notification" in window && Notification.permission === "granted") {
    try {
      const notification = new Notification("Nuevo pedido — Mila Café", {
        body: `Pedido #${id.slice(0, 8)}. Abre el panel para revisarlo.`,
        tag: `mila-order-${id}`,
        icon: "icons/icon-192.png",
      });
      notification.onclick = () => {
        window.focus();
        notification.close();
      };
    } catch (error) {
      console.warn("El navegador no permitió mostrar la notificación:", error);
    }
  }
}

function connectOrderAlerts() {
  if (realtimeChannel) return;
  realtimeState = "Conectando en tiempo real";
  updateAlertsStatus();
  const channel = supabaseDashboardClient
    .channel("mila-new-orders")
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "orders" }, (payload) => {
      if (alertsInitialized) announceNewOrder(payload.new);
      window.setTimeout(loadDashboard, 100);
    });
  realtimeChannel = channel;
  channel.subscribe((status) => {
    if (realtimeChannel !== channel) return;
    if (status === "SUBSCRIBED") {
      realtimeState = "Avisos en tiempo real conectados";
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    } else if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status)) {
      realtimeState = "Tiempo real no disponible; comprobando pedidos cada 12 segundos";
      if (!reconnectTimer) {
        reconnectTimer = window.setTimeout(async () => {
          reconnectTimer = null;
          realtimeChannel = null;
          await supabaseDashboardClient.removeChannel(channel);
          connectOrderAlerts();
        }, 15000);
      }
    }
    updateAlertsStatus();
  });
}

function isToday(dateValue) {
  const date = new Date(dateValue);
  const now = new Date();
  return date.toLocaleDateString("es-MX") === now.toLocaleDateString("es-MX");
}

function formatDate(dateValue) {
  return new Date(dateValue).toLocaleString("es-MX", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function normalizeStatus(status) {
  return String(status || "pending").toLowerCase();
}

function deliveryLabel(order) {
  return order.delivery_type === "delivery" ? "Envío a domicilio" : "Pasar a recoger";
}

function addressLabel(order) {
  if (order.delivery_type !== "delivery") return "Pickup en Mila Café";
  // Compatibilidad: solo los pedidos antiguos pueden traer referencias.
  return [order.fraccionamiento, order.calle && `Calle ${order.calle}`, order.numero && `No. ${order.numero}`,
    order.referencias?.trim() && `Referencias: ${order.referencias.trim()}`]
    .filter(Boolean)
    .join(", ");
}

async function loadRelatedData(orders) {
  profileMap = new Map();
  productMap = new Map();
  orderItemsMap = new Map();

  const userIds = [...new Set(orders.map((order) => order.user_id).filter(Boolean))];
  const orderIds = orders.map((order) => order.id).filter(Boolean);

  if (userIds.length) {
    const { data, error } = await supabaseDashboardClient
      .from("profiles")
      .select("id, name, phone")
      .in("id", userIds);
    if (error) console.warn("No se pudieron cargar perfiles de pedidos:", error);
    (data || []).forEach((profile) => profileMap.set(profile.id, profile));
  }

  if (!orderIds.length) return;
  const { data: itemRows, error: itemsError } = await supabaseDashboardClient
    .from("order_items")
    .select("id, order_id, product_id, quantity, unit_price, opciones, notas, alergias")
    .in("order_id", orderIds);
  if (itemsError) {
    console.warn("No se pudieron cargar productos de pedidos:", itemsError);
    return;
  }

  const productIds = [...new Set((itemRows || []).map((item) => item.product_id).filter(Boolean))];
  if (productIds.length) {
    const { data: products, error: productsError } = await supabaseDashboardClient
      .from("products")
      .select("id, name")
      .in("id", productIds);
    if (productsError) console.warn("No se pudieron cargar nombres de productos:", productsError);
    (products || []).forEach((product) => productMap.set(product.id, product));
  }

  (itemRows || []).forEach((item) => {
    if (!orderItemsMap.has(item.order_id)) orderItemsMap.set(item.order_id, []);
    orderItemsMap.get(item.order_id).push(item);
  });
}

function renderSummary() {
  const todayOrders = allOrders.filter((order) => isToday(order.created_at));
  const completedToday = todayOrders.filter((order) => normalizeStatus(order.status) === "completed");
  const pending = allOrders.filter((order) => normalizeStatus(order.status) === "pending");
  const completed = allOrders.filter((order) => normalizeStatus(order.status) === "completed");
  const sales = completedToday.reduce((total, order) => total + Number(order.total || 0), 0);

  $("#stat-sales").textContent = `$${money(sales)}`;
  $("#stat-orders").textContent = todayOrders.length;
  $("#stat-pending").textContent = pending.length;
  $("#stat-completed").textContent = completed.length;
  const badge = $("#pending-badge");
  badge.textContent = pending.length;
  badge.classList.toggle("hidden", pending.length === 0);
}

function renderOrderProducts(order) {
  const items = orderItemsMap.get(order.id) || [];
  if (!items.length) return "Productos no disponibles";
  return items
    .map((item) => `<div class="order-item-detail"><strong>${window.MilaMedia.escape(item.quantity)} × ${window.MilaMedia.escape(productMap.get(item.product_id)?.name || "Producto")} ($${money(item.unit_price)})</strong>${window.MilaOptions.detailHtml(item)}</div>`)
    .join("");
}

function renderOrders() {
  const statusFilter = $("#status-filter").value;
  const deliveryFilter = $("#delivery-filter").value;
  const orders = allOrders.filter((order) => {
    const statusMatches = statusFilter === "all" || normalizeStatus(order.status) === statusFilter;
    const deliveryMatches = deliveryFilter === "all" || (order.delivery_type || "pickup") === deliveryFilter;
    return statusMatches && deliveryMatches;
  });

  const list = $("#orders-list");
  if (!orders.length) {
    list.innerHTML = '<div class="dashboard-empty">No hay pedidos que coincidan con los filtros.</div>';
    return;
  }

  const escape = window.MilaMedia.escape;
  list.innerHTML = orders.map((order) => {
    const status = normalizeStatus(order.status);
    const customer = order.cliente_nombre
      ? { name: order.cliente_nombre, phone: order.cliente_telefono }
      : profileMap.get(order.user_id) || {};
    const actions = orderActions(order, status);
    return `
      <article class="order-card">
        <div class="order-card-heading">
          <div>
            <span class="order-id">Pedido #${escape(String(order.id).slice(0, 8))}</span>
            <time>${formatDate(order.created_at)}</time>
          </div>
          <span class="status-badge status-${escape(status)}">${escape(statusLabel(order, status))}</span>
        </div>
        <div class="order-card-grid">
          <div><span>Cliente</span><strong>${escape(customer.name || "Cliente")}${customer.phone ? ` · ${escape(customer.phone)}` : ""}</strong>${order.cliente_nombre ? " <small>Invitado</small>" : ""}</div>
          <div><span>Productos</span><div>${renderOrderProducts(order)}</div></div>
          <div><span>Total</span><strong>$${money(order.total)}</strong></div>
          ${order.wallet_used > 0 ? `<div><span>Saldo usado</span><strong>-$${money(order.wallet_used)}</strong></div>
          <div><span>Por cobrar</span><strong>$${money(order.total - order.wallet_used)}</strong></div>` : ""}
          <div><span>Forma de pago</span><strong>${escape(order.payment_method || "No indicada")}</strong></div>
          <div><span>Entrega</span><strong>${deliveryLabel(order)}</strong></div>
          <div><span>Dirección</span><strong>${escape(addressLabel(order))}</strong></div>
        </div>
        ${window.MilaOptions.allergies(order.alergias).length ? `<p class="allergy-alert"><strong>ALERGIAS:</strong> ${window.MilaMedia.escape(window.MilaOptions.allergies(order.alergias).join(", "))}</p>` : ""}
        ${actions}
      </article>
    `;
  }).join("");

  list.querySelectorAll("[data-order-action]").forEach((button) => {
    button.addEventListener("click", () => runOrderAction(button));
  });
}

const STAGE_LABELS = {
  preparando: "En preparación",
  recogiendo: "Recogiendo",
  en_ruta: "En ruta",
  entregado: "Entregado",
  listo: "Listo para recoger",
};
const DELIVERY_FLOW = ["preparando", "recogiendo", "en_ruta", "entregado"];
const PICKUP_FLOW = ["preparando", "listo"];

function statusLabel(order, status) {
  if (status === "completed") return "Entregado y pagado";
  if (status === "cancelled") return "Cancelado";
  return STAGE_LABELS[order.etapa] || "Nuevo";
}

function orderActions(order, status) {
  if (status !== "pending") return "";
  const orderId = window.MilaMedia.escape(order.id);
  const isDelivery = order.delivery_type === "delivery";
  const flow = isDelivery ? DELIVERY_FLOW : PICKUP_FLOW;
  const index = flow.indexOf(order.etapa);
  const nextStage = flow[index + 1];
  const lastStage = flow[flow.length - 1];
  let primary;
  if (nextStage) {
    primary = `<button class="btn btn-primary" type="button" data-order-action="stage" data-stage="${nextStage}" data-order-id="${orderId}">Marcar: ${STAGE_LABELS[nextStage]}</button>`;
  } else if (order.etapa === lastStage) {
    primary = `<button class="btn btn-primary" type="button" data-order-action="redeem" data-order-id="${orderId}">${isDelivery ? "Pagado" : "Entregado y pagado"}</button>`;
  }
  const cancel = `<button class="btn btn-secondary btn-danger-text" type="button" data-order-action="cancel" data-order-id="${orderId}">Cancelar pedido</button>`;
  return `<div class="order-actions">${primary || ""}${cancel}</div>`;
}

async function runOrderAction(button) {
  const orderId = button.dataset.orderId;
  const action = button.dataset.orderAction;
  const feedback = $("#dashboard-feedback");
  if (action === "cancel" && !window.confirm("¿Cancelar este pedido? Los pedidos cancelados no dan cashback.")) return;

  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Guardando…";
  try {
    if (action === "stage") {
      await adminRpc("admin_set_order_stage", { p_order_id: orderId, p_etapa: button.dataset.stage });
      feedback.textContent = "Estado del pedido actualizado.";
    } else if (action === "redeem") {
      await adminRpc("admin_redeem_order", { p_order_id: orderId });
      feedback.textContent = "Pedido pagado: saldo y cashback actualizados.";
    } else if (action === "cancel") {
      await adminRpc("admin_cancel_order", { p_order_id: orderId });
      feedback.textContent = "Pedido cancelado.";
    }
    await loadDashboard();
  } catch (error) {
    console.error("Acción de pedido falló:", error);
    feedback.textContent = `No se pudo actualizar el pedido: ${error.message}.`;
    button.disabled = false;
    button.textContent = original;
  }
}

async function loadDashboard() {
  if (dashboardLoading) return;
  dashboardLoading = true;
  try {
    const { data, error } = await supabaseDashboardClient
      .from("orders")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) throw error;

    allOrders = data || [];
    if (alertsInitialized) {
      allOrders.forEach(announceNewOrder);
    } else {
      seenOrderIds = new Set(allOrders.map((order) => String(order.id)));
      alertsInitialized = true;
    }
    await loadRelatedData(allOrders);
    renderSummary();
    renderOrders();
    $("#last-updated").textContent = `Actualizado ${new Date().toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}`;
  } catch (error) {
    console.error("No se pudo cargar el dashboard:", error);
    $("#dashboard-feedback").textContent = `No se pudieron cargar los pedidos: ${error.message || error}.`;
  } finally {
    dashboardLoading = false;
  }
}

// Quién abre el panel: primero la entrada con correo; si este dispositivo aún
// tiene la sesión anterior, se usa mientras exista.
async function findAdminProfile() {
  const { data: auth } = await supabaseDashboardClient.auth.getSession();
  if (auth?.session) {
    const { data, error } = await supabaseDashboardClient.rpc("mi_cuenta");
    if (error || !data?.ok) return { message: "No se pudo comprobar tu cuenta. Revisa tu internet y recarga la página." };
    if (data.data?.is_admin === true) return { profile: data.data };
    return { canLink: true, message: "Este correo todavía no está unido a una cuenta de administrador." };
  }
  const session = getSession();
  if (!session?.id) return { message: "Entra primero con tu correo desde el menú y vuelve a abrir el panel." };
  const { data: profile, error } = await supabaseDashboardClient
    .from("profiles")
    .select("id, name, is_admin")
    .eq("id", session.id)
    .maybeSingle();
  if (error || !profile) return { message: "Entra primero con tu correo desde el menú y vuelve a abrir el panel." };
  if (profile.is_admin !== true) return { message: "Este perfil no tiene permisos de administrador." };
  return { profile };
}

async function linkAdmin(event) {
  event.preventDefault();
  const submit = $("#admin-link-form button[type=submit]");
  const errorBox = $("#admin-link-error");
  submit.disabled = true;
  errorBox.textContent = "";
  try {
    const { data, error } = await supabaseDashboardClient.rpc("vincular_admin", {
      p_phone: $("#admin-link-phone").value.replace(/\D/g, ""),
      p_pin: $("#admin-link-pin").value.trim(),
    });
    if (error) throw new Error(error.message);
    if (!data?.ok) { errorBox.textContent = data?.error || "No se pudo unir la cuenta."; return; }
    $("#admin-link-form").classList.add("hidden");
    askForPin(data.data);
  } catch {
    errorBox.textContent = "No pudimos conectar. Revisa tu internet e intenta otra vez.";
  } finally {
    $("#admin-link-pin").value = "";
    submit.disabled = false;
  }
}

async function initDashboard() {
  const { profile, canLink, message } = await findAdminProfile();
  if (profile) {
    askForPin(profile);
    return;
  }
  setAccessMessage(message);
  if (canLink) {
    $("#admin-link-form").addEventListener("submit", linkAdmin);
    $("#admin-link-form").classList.remove("hidden");
    $("#admin-link-phone").focus();
  }
}

function askForPin(profile) {
  adminId = profile.id;
  $("#admin-name").textContent = profile.name || "Administrador";
  $("#pin-form").classList.remove("hidden");
  $("#dashboard-access-message").textContent = "Escribe tu PIN de administrador para continuar.";
  $("#admin-pin").focus();
  $("#pin-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const pin = $("#admin-pin").value.trim();
    const submit = $("#pin-form button[type=submit]");
    submit.disabled = true;
    $("#pin-error").textContent = "";
    try {
      const { data, error } = await supabaseDashboardClient.rpc("admin_login", { p_admin_id: adminId, p_pin: pin });
      if (error) throw new Error(error.message);
      if (!data || data.ok !== true) {
        $("#pin-error").textContent = data?.error || "No se pudo validar el PIN.";
        return;
      }
      adminPin = pin;
      $("#admin-pin").value = "";
      $("#pin-form").classList.add("hidden");
      $("#dashboard-access").classList.add("hidden");
      $("#dashboard-content").classList.remove("hidden");
      if (!dashboardStarted) {
        dashboardStarted = true;
        await startDashboard();
      } else {
        await loadDashboard();
      }
    } catch (error) {
      $("#pin-error").textContent = `No se pudo validar el PIN: ${error.message}.`;
    } finally {
      submit.disabled = false;
    }
  });
}

let dashboardStarted = false;

// ------------------------ CUENTAS POR CONFIRMAR ------------------------
async function loadAccountRequests() {
  if (!adminPin) return;
  const { data, error } = await supabaseDashboardClient
    .rpc("admin_account_requests", { p_admin_id: adminId, p_pin: adminPin });
  if (error || !data?.ok) {
    console.warn("No se pudieron cargar las cuentas por confirmar:", error || data?.error);
    return;
  }
  renderAccountRequests(data.data || []);
}

function renderAccountRequests(requests) {
  const escape = window.MilaMedia.escape;
  $("#account-requests").classList.toggle("hidden", !requests.length);
  $("#account-requests-list").innerHTML = requests.map((request) => `
    <article class="account-request">
      <div>
        <strong>${escape(request.nombre || "Cliente")} · ${escape(request.telefono)}</strong>
        <span>Correo: ${escape(request.correo)}</span>
        <span>Código: <b class="account-request-code">${escape(request.codigo)}</b></span>
        ${request.cambia_correo ? "<span>Esta cuenta ya usa otro correo. Si confirmas, lo cambia por este.</span>" : ""}
      </div>
      <div class="order-actions">
        <button class="btn btn-primary" type="button" data-request-approve="true" data-request-id="${escape(request.id)}">Confirmar</button>
        <button class="btn btn-secondary" type="button" data-request-approve="false" data-request-id="${escape(request.id)}">Rechazar</button>
      </div>
    </article>`).join("");
  $("#account-requests-list").querySelectorAll("[data-request-id]").forEach((button) =>
    button.addEventListener("click", () => resolveAccountRequest(button)));
}

async function resolveAccountRequest(button) {
  const approve = button.dataset.requestApprove === "true";
  const feedback = $("#account-requests-feedback");
  if (approve && !window.confirm("¿El código te llegó por WhatsApp desde el mismo teléfono de la cuenta?")) return;
  button.disabled = true;
  try {
    await adminRpc("admin_resolve_account_request", { p_request_id: button.dataset.requestId, p_aprobar: approve });
    $("#dashboard-feedback").textContent = approve ? "Cuenta confirmada. Avísale al cliente." : "Solicitud rechazada.";
    feedback.textContent = "";
    await loadAccountRequests();
  } catch (error) {
    feedback.textContent = `No se pudo guardar: ${error.message}.`;
    button.disabled = false;
  }
}

function initChangePin() {
  const modal = $("#pin-modal");
  const message = $("#cp-message");
  const close = () => modal.classList.add("hidden");
  $("#change-pin-open").addEventListener("click", () => {
    $("#change-pin-form").reset();
    message.textContent = "";
    message.classList.add("error-text");
    modal.classList.remove("hidden");
    $("#cp-current").focus();
  });
  $("#pin-modal-close").addEventListener("click", close);
  modal.addEventListener("click", (event) => { if (event.target === modal) close(); });
  $("#change-pin-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const current = $("#cp-current").value.trim();
    const next = $("#cp-new").value.trim();
    message.classList.add("error-text");
    if (next !== $("#cp-confirm").value.trim()) {
      message.textContent = "El PIN nuevo y su confirmación no coinciden.";
      return;
    }
    const save = $("#cp-save");
    save.disabled = true;
    message.textContent = "";
    try {
      // Llamada directa: un error aquí no debe sacar al administrador del panel.
      const { data, error } = await supabaseDashboardClient.rpc("admin_change_pin", {
        p_admin_id: adminId,
        p_pin: current,
        p_new_pin: next,
      });
      if (error) throw new Error(error.message);
      if (data && data.ok === false) {
        message.textContent = data.error || "No se pudo cambiar el PIN.";
        return;
      }
      adminPin = next;
      $("#change-pin-form").reset();
      message.classList.remove("error-text");
      message.textContent = "PIN actualizado.";
    } catch (error) {
      message.textContent = error.message;
    } finally {
      save.disabled = false;
    }
  });
}

async function startDashboard() {
  document.querySelectorAll(".admin-tab").forEach((tab) => {
    tab.addEventListener("click", () => showTab(tab.dataset.tab));
  });
  if (typeof initCatalogAdmin === "function") initCatalogAdmin();
  initChangePin();
  $("#refresh-dashboard").addEventListener("click", () => { loadDashboard(); loadAccountRequests(); });
  $("#status-filter").addEventListener("change", renderOrders);
  $("#delivery-filter").addEventListener("change", renderOrders);
  $("#dashboard-logout").addEventListener("click", async () => {
    if (reconnectTimer) window.clearTimeout(reconnectTimer);
    if (realtimeChannel) supabaseDashboardClient.removeChannel(realtimeChannel);
    localStorage.removeItem(SESSION_STORAGE_KEY);
    localStorage.removeItem("milaCafeAddress");
    try { await supabaseDashboardClient.auth.signOut({ scope: "local" }); } catch (error) { console.warn(error); }
    window.location.href = "index.html";
  });
  $("#enable-order-sound").addEventListener("click", async () => {
    try {
      audioContext ||= new (window.AudioContext || window.webkitAudioContext)();
      await audioContext.resume();
    } catch (error) {
      console.warn("El navegador no permitió el sonido:", error);
    }
    updateAlertsStatus();
  });
  $("#enable-order-notifications").addEventListener("click", async () => {
    try {
      await Notification.requestPermission();
    } catch (error) {
      console.warn("No se pudo solicitar permiso de notificaciones:", error);
    }
    updateAlertsStatus();
  });
  window.addEventListener("beforeunload", () => {
    if (reconnectTimer) window.clearTimeout(reconnectTimer);
    if (realtimeChannel) supabaseDashboardClient.removeChannel(realtimeChannel);
  });

  await loadDashboard();
  updateAlertsStatus();
  connectOrderAlerts();
  loadAccountRequests();
  window.setInterval(loadDashboard, 12000);
  window.setInterval(loadAccountRequests, 60000);
}
