const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const vm = require("node:vm");
const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const product = () => ({ id: "p", name: "Latte", category: "Café", price: 50, active: true, activo: true });
function environment(admin = false) {
  const dom = new JSDOM(read(admin ? "dashboard.html" : "index.html"), {
    url: "https://mila.test/", runScripts: "outside-only",
  });
  const w = dom.window;
  // Evaluate as classic script tags, not eval blocks with isolated lexical scope.
  const context = dom.getInternalVMContext();
  w.eval = (code) => vm.runInContext(code, context);
  const fixture = {
    products: [product()],
    product_option_groups: [{product_id:"p",group_id:"milk",activo:true}],
    option_groups: [{id:"milk",nombre:"Tipo de leche",obligatorio:true,max_opciones:1,orden:0,activo:true}],
    options: [{id:"oat",group_id:"milk",nombre:"Avena",precio_extra:20,orden:0,activo:true},
      {id:"whole",group_id:"milk",nombre:"Entera",precio_extra:0,orden:1,activo:true}],
    product_images: [], orders: [], order_items: [], profiles: [],
  };
  const calls = [], rpcCalls = [], uploads = [], errors = [];
  let rpcFailure = null, serial = 0;
  const client = {
    from(table) {
      const query = { table, operation: "select", filters: [], payload: null };
      calls.push(query);
      const chain = {
        select(fields) { query.fields = fields; return this; },
        eq(key, value) { query.filters.push([key,value]); return this; },
        in(key, value) { query.filters.push([key,value]); return this; },
        order(key, direction = {}) { query.sort = [key,direction]; return this; },
        limit(value) { query.limit = value; return this; },
        insert(payload) { query.operation = "insert"; query.payload = payload; return this; },
        async execute(single = false) {
          let rows;
          if (query.operation === "insert") {
            rows = Array.isArray(query.payload) ? query.payload : [{id:"order",created_at:new Date().toISOString(),...query.payload}];
            fixture[table].push(...rows);
          } else {
            rows = (fixture[table] || []).filter((row) => query.filters.every(([key,value]) =>
              Array.isArray(value) ? value.includes(row[key]) : row[key] === value));
            if (query.sort) rows = [...rows].sort((a,b) => (Number(a[query.sort[0]]) || 0) - (Number(b[query.sort[0]]) || 0));
            if (query.limit) rows = rows.slice(0, query.limit);
            if (table === "orders") rows = rows.map((order) => ({
              ...order, total: fixture.order_items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0),
              cashback_earned: fixture.order_items.reduce((sum, item) => sum + item.unit_price * item.quantity * 0.05, 0),
            }));
          }
          return {data:single ? rows[0] || null : rows,error:null};
        },
        single() { return this.execute(true); },
        maybeSingle() { return this.execute(true); },
        then(resolve, reject) { return this.execute().then(resolve,reject); },
      };
      return chain;
    },
    auth: {
      // En el menú cada prueba pone su cliente a mano: el arranque no debe cambiarlo.
      getSession() { return admin ? Promise.resolve({data:{session:fixture.session || null}}) : new Promise(() => {}); },
      async signOut() { return {error:null}; },
      onAuthStateChange() {},
    },
    async rpc(name, args) {
      rpcCalls.push({name,args});
      if (fixture.rpc?.[name]) return {data:fixture.rpc[name](args),error:null};
      if (rpcFailure) { const message = rpcFailure; rpcFailure = null; return {data:{ok:false,error:message},error:null}; }
      let data;
      if (name === "admin_set_product_active") {
        const row = fixture.products.find((item) => item.id === args.p_id);
        row.active = args.p_activo;
        row.activo = args.p_activo;
        data = row;
      } else if (name === "admin_set_product_option_group") {
        let row = fixture.product_option_groups.find((item) => item.product_id === args.p_product_id && item.group_id === args.p_group_id);
        if (!row) { row = {product_id:args.p_product_id,group_id:args.p_group_id}; fixture.product_option_groups.push(row); }
        row.activo = args.p_asignado;
        data = row;
      } else if (name === "admin_save_option_group" || name === "admin_save_option") {
        const table = name === "admin_save_option_group" ? "option_groups" : "options";
        let row = fixture[table].find((item) => item.id === args.p_id);
        if (!row) { row = {id:`created-${++serial}`}; fixture[table].push(row); }
        Object.entries(args).filter(([key]) => !["p_admin_id","p_pin","p_id"].includes(key))
          .forEach(([key,value]) => { row[key.slice(2)] = value; });
        data = row;
      } else {
        const p = fixture.products.find((item) => item.id === args.p_product_id);
        let photos = fixture.product_images.filter((item) => item.product_id === p.id).sort((a,b) => a.orden-b.orden);
        if (name === "admin_add_product_image") {
          if (!photos.length && p.image_url) photos.push({id:`photo-${++serial}`,product_id:p.id,url:p.image_url,orden:0});
          photos.push({id:`photo-${++serial}`,product_id:p.id,url:args.p_url,orden:photos.length});
        } else if (name === "admin_reorder_product_images") {
          photos = args.p_image_ids.map((id,index) => ({...photos.find((photo) => photo.id === id),orden:index}));
        } else if (name === "admin_delete_product_image") photos = photos.filter((photo) => photo.id !== args.p_image_id);
        else if (name === "admin_clear_product_main_image") photos.shift();
        else throw new Error(`Unexpected RPC: ${name}`);
        fixture.product_images = fixture.product_images.filter((item) => item.product_id !== p.id).concat(photos);
        p.image_url = photos[0]?.url || null;
        data = photos;
      }
      return {data:{ok:true,data},error:null};
    },
    storage: {from() {return {
      async upload(name, blob) { uploads.push({name,size:blob.size}); return {error:null}; },
      getPublicUrl(name) {return {data:{publicUrl:`https://images.test/${name}`}};},
    };}},
  };
  w.supabase = {createClient:() => client};
  w.console.error = (...messages) => errors.push(messages);
  w.setTimeout = () => 1;
  w.clearTimeout = () => {};
  w.confirm = () => true;
  w.HTMLElement.prototype.scrollIntoView = function() { this.scrolledIntoView = true; };
  w.HTMLElement.prototype.scrollTo = function({left}) { this.scrollLeft = left; this.dispatchEvent(new w.Event("scroll")); };
  w.eval(read("product-media.js"));
  w.eval(read("product-customization.js"));
  if (admin) {
    ["dashboard.js","dashboard-media.js","dashboard-options.js","dashboard-catalog.js"].forEach((file) => w.eval(read(file)));
    w.eval('adminId = "test-admin"; adminPin = "123456";');
    w.AdminMedia.init();
    w.AdminOptions.init();
  } else {
    w.eval(read("client-product-sheet.js"));
    w.eval(read("customer-access.js"));
    w.eval(read("menu-motion.js"));
    w.eval(read("main.js"));
    w.eval('currentUser = {id:"customer",name:"Prueba",phone:"0000000000",wallet_balance:0}; cart = [];');
  }
  const $ = (selector) => w.document.querySelector(selector);
  const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
  const change = (selector, value) => { const input = $(selector); input.value = value; input.dispatchEvent(new w.Event("change",{bubbles:true})); };
  return {dom,w,fixture,calls,rpcCalls,uploads,errors,$,flush,change,failRpc: (message) => { rpcFailure = message; }};
}

test("admin catalog shows hidden products and can reactivate them", async () => {
  const h = environment(true);
  h.fixture.products.push({
    ...product(), id: "hidden", name: "Producto oculto", active: false, activo: false,
  });

  await h.w.eval("loadAdminProducts()");

  const catalogQuery = h.calls.filter((call) => call.table === "products").at(-1);
  assert.deepEqual(catalogQuery.filters, [], "the admin catalog must not filter inactive products");
  assert.ok(h.$('[data-id="p"]'), "active products remain listed");
  assert.ok(h.$('[data-id="hidden"]'), "inactive products remain listed");
  assert.match(h.$('[data-id="hidden"] .switch-text').textContent, /Oculto/);

  const toggle = h.$('[data-product-toggle="hidden"]');
  toggle.checked = true;
  toggle.dispatchEvent(new h.w.Event("change", { bubbles: true }));
  await h.flush();

  const activation = h.rpcCalls.find((call) => call.name === "admin_set_product_active");
  assert.equal(activation.args.p_id, "hidden");
  assert.equal(activation.args.p_activo, true);
  assert.equal(activation.args.p_admin_id, "test-admin");
  assert.equal(activation.args.p_pin, "123456");
  assert.equal(h.fixture.products.find((item) => item.id === "hidden").active, true);
  assert.equal(h.fixture.products.find((item) => item.id === "hidden").activo, true);
  assert.match(h.$('[data-id="hidden"] .switch-text').textContent, /Activo/);
  h.dom.window.close();
});

test("customer product query still limits the menu to products active in both fields", async () => {
  const h = environment();
  h.fixture.products.push({
    ...product(), id: "hidden", name: "Producto oculto", active: false, activo: false,
  });

  await h.w.eval("loadProducts()");

  const catalogQuery = h.calls.filter((call) => call.table === "products").at(-1);
  assert.deepEqual(catalogQuery.filters, [["active", true], ["activo", true]]);
  assert.deepEqual(Array.from(h.w.eval("products.map((item) => item.id)")), ["p"]);
  h.dom.window.close();
});

test("only active assignments, active groups and active options reach the customer", async () => {
  const h = environment();
  h.fixture.product_option_groups.push({product_id:"p",group_id:"unassigned",activo:false},{product_id:"p",group_id:"hidden",activo:true});
  h.fixture.option_groups.push({id:"unassigned",nombre:"No asignado",activo:true},{id:"hidden",nombre:"Oculto",activo:false});
  h.fixture.options.push({id:"hidden-option",group_id:"milk",nombre:"Oculta",precio_extra:99,activo:false});
  const map = await h.w.MilaOptions.load(h.w.supabase.createClient(), ["p"]);
  assert.deepEqual(Array.from(map.get("p"), (group) => group.id), ["milk"]);
  assert.deepEqual(Array.from(map.get("p")[0].options, (option) => option.id), ["oat","whole"]);
  for (const table of ["product_option_groups","option_groups","options"]) {
    assert.ok(h.calls.find((call) => call.table === table).filters.some(([key,value]) => key === "activo" && value === true));
  }
  h.dom.window.close();
});

test("product sheet highlights missing mandatory selections and prices extras and quantity live", async () => {
  const h = environment();
  h.w.eval(`openProductModal(${JSON.stringify(product())})`);
  await h.flush();
  assert.equal(h.$("#product-sheet-footer").parentElement, h.$("#modal-product-body").parentElement);
  assert.match(h.$("#sheet-add").textContent, /Agregar 1 al carrito · MXN 50.00/);
  h.$("#sheet-add").click();
  assert.ok(h.$('[data-group-id="milk"].option-group').classList.contains("is-invalid"));
  h.$('[data-option-id="oat"]').click();
  h.$("#sheet-plus").click();
  assert.match(h.$("#sheet-add").textContent, /Agregar 2 al carrito · MXN 140.00/);
  h.$("#sheet-instructions").value = "Muy caliente";
  h.$('[data-allergy][value="Sin lácteos"]').click();
  h.$('[data-allergy][value="Otra"]').click();
  h.$("#sheet-add").click();
  assert.match(h.$("#sheet-allergy-error").textContent, /Describe/);
  h.$("#sheet-allergy-extra").value = "Soya";
  h.$("#sheet-add").click();
  const cart = h.w.eval("cart");
  assert.equal(cart.length, 1);
  assert.equal(cart[0].qty, 2);
  assert.equal(cart[0].unitPrice, 70);
  assert.equal(cart[0].notas, "Muy caliente");
  assert.deepEqual(Array.from(cart[0].alergias), ["Sin lácteos","Otra: Soya"]);
  assert.equal(h.w.document.body.classList.contains("product-sheet-open"), false);
  h.dom.window.close();
});

test("radio and checkbox groups enforce their maximum and optional choices can be cleared", async () => {
  const h = environment();
  h.fixture.product_option_groups.push({product_id:"p",group_id:"extras",activo:true});
  h.fixture.option_groups.push({id:"extras",nombre:"Extras",obligatorio:false,max_opciones:2,orden:1,activo:true});
  h.fixture.options.push(...["a","b","c"].map((id,orden) => ({id,group_id:"extras",nombre:id,precio_extra:5,orden,activo:true})));
  h.w.eval(`openProductModal(${JSON.stringify(product())})`);
  await h.flush();
  h.$('[data-option-id="oat"]').click();
  h.$('[data-option-id="whole"]').click();
  assert.equal(h.$('[data-option-id="oat"]').checked, false);
  h.$('[data-option-id="a"]').click();
  h.$('[data-option-id="b"]').click();
  assert.equal(h.$('[data-option-id="c"]').disabled, true);
  assert.match(h.$("#sheet-add").textContent, /MXN 60.00/);
  h.$('[data-option-id="a"]').click();
  assert.equal(h.$('[data-option-id="c"]').disabled, false);
  h.dom.window.close();
});

test("identical configurations merge but different notes, allergies or options stay as separate lines", () => {
  const h = environment();
  h.w.eval(`const testProduct = ${JSON.stringify(product())};
    addProductToCart(testProduct,1,{notas:"Caliente"});
    addProductToCart(testProduct,2,{notas:"Caliente"});
    addProductToCart(testProduct,1,{notas:"Frío"});
    addProductToCart(testProduct,1,{notas:"Caliente",alergias:["Sin gluten"]});`);
  const cart = h.w.eval("cart");
  assert.equal(cart.length,3);
  assert.equal(cart[0].qty,3);
  assert.equal(h.w.eval("cartSubtotal()"),250);
  h.w.eval("renderCart()");
  assert.equal(h.$("#cart-items").querySelectorAll(".cart-item-row").length,3);
  h.$('[data-line-index="1"]').click();
  assert.equal(h.w.eval("cart.length"),2);
  assert.equal(h.w.eval('cart[1].alergias[0]'),"Sin gluten");
  h.dom.window.close();
});

test("equal-priced different options remain separate; selection order does not change line identity", () => {
  const h = environment();
  h.w.eval(`const p = ${JSON.stringify(product())};
    p.optionGroups = [{id:"extras",max_opciones:2,options:[{id:"a"},{id:"b"}]}];
    const a = {group_id:"extras",option_id:"a",nombre:"A",precio_extra:5};
    const b = {group_id:"extras",option_id:"b",nombre:"B",precio_extra:5};
    addProductToCart(p,1,{opciones:[a]});
    addProductToCart(p,1,{opciones:[b]});
    addProductToCart(p,1,{opciones:[a,b],alergias:["Sin gluten","Sin lácteos"]});
    addProductToCart(p,1,{opciones:[b,a],alergias:["Sin lácteos","Sin gluten"]});`);
  assert.equal(h.w.eval("cart.length"),3);
  assert.equal(h.w.eval("cart[2].qty"),2);
  assert.equal(h.w.eval("cart[0].unitPrice"),55);
  h.dom.window.close();
});

test("checkout sends every line with its own options, notes and allergies", async () => {
  const h = environment();
  h.w.eval(`const p = ${JSON.stringify(product())};
    const groups = [{id:"milk",obligatorio:true,max_opciones:1,options:[{id:"oat"},{id:"whole"}]}];
    p.optionGroups = groups;
    addProductToCart(p,2,{opciones:[{group_id:"milk",grupo:"Tipo de leche",option_id:"oat",nombre:"Avena",precio_extra:20}],notas:"Caliente",alergias:["Sin lácteos"]});
    addProductToCart(p,1,{opciones:[{group_id:"milk",grupo:"Tipo de leche",option_id:"whole",nombre:"Entera",precio_extra:0}],notas:"Frío",alergias:["Sin gluten"]});
    openCart();`);
  assert.equal(h.$("#cart-cashback").textContent,"$9.50");
  h.fixture.rpc = {crear_pedido: () => ({ok:true,data:{id:"order",total:190,cashback_earned:9.5,wallet_used:0}})};
  await h.w.eval("handleCheckout()");
  const order = h.rpcCalls.find((call) => call.name === "crear_pedido").args;
  assert.equal(order.p_items.length,2);
  assert.equal(order.p_total_esperado,190);
  assert.equal(order.p_items[0].quantity,2);
  assert.deepEqual([...order.p_items[0].option_ids],["oat"]);
  assert.equal(order.p_items[0].notas,"Caliente");
  assert.equal(order.p_items[1].notas,"Frío");
  assert.deepEqual([...order.p_items[0].alergias],["Sin lácteos"]);
  assert.deepEqual([...order.p_items[1].alergias],["Sin gluten"]);
  assert.match(h.$("#ticket-detail").textContent,/Avena/);
  assert.match(h.$("#ticket-detail").textContent,/Frío/);
  const whatsapp = decodeURIComponent(h.$("#btn-whatsapp").href);
  assert.match(whatsapp,/Tipo de leche: Avena \(\+MXN 20.00\)/);
  assert.match(whatsapp,/ALERGIAS: Sin gluten/);
  assert.match(whatsapp,/Instrucciones: Caliente/);
  assert.equal(h.w.eval("cart.length"),0);
  h.dom.window.close();
});

test("checkout rechecks active catalog and blocks removed options without creating an order", async () => {
  const h = environment();
  h.w.eval(`const p = ${JSON.stringify(product())};
    p.optionGroups = [{id:"milk",obligatorio:true,max_opciones:1,options:[{id:"oat"}]}];
    addProductToCart(p,1,{opciones:[{group_id:"milk",option_id:"oat",nombre:"Avena",precio_extra:20}]});`);
  h.fixture.options[0].activo = false;
  await h.w.eval("handleCheckout()");
  assert.equal(h.rpcCalls.length,0);
  assert.match(h.$("#checkout-error").textContent,/ya no está disponible/);
  assert.equal(h.$("#btn-checkout").disabled,false);
  h.dom.window.close();
});

test("dashboard preserves repeated product lines and supports historical rows without snapshots", () => {
  const h = environment(true);
  h.w.eval(`productMap.set("p", {name:"Latte"});
    orderItemsMap.set("old",[
      {quantity:1,product_id:"p",unit_price:50},
      {quantity:2,product_id:"p",unit_price:70,opciones:[{grupo:"Leche",nombre:"Avena",precio_extra:20}],notas:"<script>no</script>",alergias:["Sin lácteos"]}
    ]);`);
  const html = h.w.eval('renderOrderProducts({id:"old"})');
  assert.match(html,/1 × Latte/);
  assert.match(html,/2 × Latte/);
  assert.match(html,/Avena/);
  assert.match(html,/allergy-alert/);
  assert.doesNotMatch(html,/<script>/);
  h.dom.window.close();
});

test("admin assigns, removes, creates and hides through PIN RPCs only, preserving error messages", async () => {
  const h = environment(true);
  await h.w.AdminOptions.assignments(h.fixture.products[0]);
  const assigned = h.$('[data-assign-group="milk"]');
  assigned.click();
  await h.flush();
  assert.equal(h.fixture.product_option_groups[0].activo,false);
  assert.equal(h.rpcCalls[0].name,"admin_set_product_option_group");
  assert.equal(h.rpcCalls[0].args.p_pin,"123456");
  h.$("#option-editor-open").click();
  await h.flush();
  h.$("#og-name").value = "Jarabes";
  h.$("#og-max").value = "2";
  h.$("#option-group-form").dispatchEvent(new h.w.Event("submit",{cancelable:true}));
  await h.flush();
  const newGroup = h.fixture.option_groups.find((group) => group.nombre === "Jarabes");
  assert.ok(newGroup);
  h.$("#op-name").value = "Vainilla";
  h.$("#op-price").value = "12";
  h.$("#option-form").dispatchEvent(new h.w.Event("submit",{cancelable:true}));
  await h.flush();
  const newOption = h.fixture.options.find((option) => option.nombre === "Vainilla");
  assert.equal(newOption.precio_extra,12);
  h.$(`[data-edit-option="${newOption.id}"]`).click();
  h.$("#op-active").checked = false;
  h.$("#option-form").dispatchEvent(new h.w.Event("submit",{cancelable:true}));
  await h.flush();
  assert.equal(newOption.activo,false);
  assert.ok(h.fixture.options.includes(newOption));
  h.failRpc("Mensaje exacto de la función");
  h.$("#og-active").checked = false;
  h.$("#option-group-form").dispatchEvent(new h.w.Event("submit",{cancelable:true}));
  await h.flush();
  assert.equal(h.$("#option-editor-feedback").textContent,"Mensaje exacto de la función");
  assert.equal(h.calls.some((call) => call.operation !== "select"),false);
  h.dom.window.close();
});

test("admin gallery keeps legacy principal, uploads unique sub-1MB files, reorders and clears references", async () => {
  const h = environment(true);
  h.fixture.products[0].image_url = "https://images.test/legacy.jpg";
  h.w.MilaMedia.compress = async () => new h.w.Blob(["compressed"],{type:"image/jpeg"});
  await h.w.AdminMedia.open(h.fixture.products[0]);
  Object.defineProperty(h.$("#pf-photo"),"files",{configurable:true,value:[new h.w.File(["a"],"a.png"),new h.w.File(["b"],"b.png")]});
  h.$("#pf-photo").dispatchEvent(new h.w.Event("change"));
  await h.flush();
  assert.equal(h.fixture.product_images.length,3);
  assert.equal(h.uploads.length,2);
  assert.notEqual(h.uploads[0].name,h.uploads[1].name);
  assert.ok(h.uploads.every((upload) => upload.size < 1000000));
  const last = h.fixture.product_images[2].url;
  h.$('[data-photo-main="2"]').click();
  await h.flush();
  assert.equal(h.fixture.products[0].image_url,last);
  h.$("#pf-photo-clear").click();
  await h.flush();
  assert.equal(h.fixture.product_images.length,2);
  assert.notEqual(h.fixture.products[0].image_url,last);
  h.failRpc("No se puede borrar esta foto");
  h.$('[data-photo-delete="0"]').click();
  await h.flush();
  assert.equal(h.$("#pf-photo-status").textContent,"No se puede borrar esta foto");
  assert.equal(h.calls.some((call) => call.operation !== "select"),false);
  Object.defineProperty(h.$("#pf-photo"),"files",{configurable:true,value:Array.from({length:4},() => new h.w.File(["a"],"a.png"))});
  h.$("#pf-photo").dispatchEvent(new h.w.Event("change"));
  await h.flush();
  assert.match(h.$("#pf-photo-status").textContent,/Máximo 5 fotos/);
  assert.equal(h.uploads.length,2);
  h.dom.window.close();
});

test("compression reduces quality until the JPEG is strictly below 1 MB and frees the temporary URL", async () => {
  const h = environment();
  const qualities = [], revoked = [];
  h.w.URL.createObjectURL = () => "blob:test-photo";
  h.w.URL.revokeObjectURL = (url) => revoked.push(url);
  h.w.Image = class {
    width = 4000; height = 3000;
    set src(value) { this.onload(); }
  };
  const createElement = h.w.document.createElement.bind(h.w.document);
  h.w.document.createElement = (tag) => {
    if (tag !== "canvas") return createElement(tag);
    return {
      getContext: () => ({fillRect(){},drawImage(){}}),
      toBlob(callback, type, quality) {
        assert.equal(type,"image/jpeg");
        qualities.push(quality);
        callback({size:quality > 0.7 ? 1000000 : 800000});
      },
    };
  };
  const blob = await h.w.MilaMedia.compress(new h.w.File(["a"],"a.png"));
  assert.equal(blob.size,800000);
  assert.deepEqual(qualities,[0.82,0.65]);
  assert.deepEqual(revoked,["blob:test-photo"]);
  h.dom.window.close();
});

// ---------- Motion layer: it must never change what the customer can do ----------
const pointer = (h, type, target, { x = 0, y = 0, id = 1, kind = "touch" } = {}) => {
  const Ctor = h.w.PointerEvent || h.w.MouseEvent;
  const event = new Ctor(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: id, pointerType: kind, isPrimary: true });
  [["pointerId", id], ["pointerType", kind], ["isPrimary", true]].forEach(([key, value]) => {
    if (event[key] !== value) Object.defineProperty(event, key, { value });
  });
  target.dispatchEvent(event);
};
const menuEnvironment = () => {
  const h = environment();
  h.w.eval(`products = ${JSON.stringify([
    { ...product(), id: "a" },
    { ...product(), id: "b", name: "Chai", category: "Té", price: 45 },
  ])}; renderMenu();`);
  return h;
};

test("a held touch tilts the photo toward the finger, springs back on release and never fights scrolling", () => {
  const h = menuEnvironment();
  const timers = [];
  h.w.setTimeout = (fn) => { timers.push(fn); return timers.length; };
  const card = h.$("#products-grid .product-card");
  card.querySelector(".product-image-wrap").getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 200 });
  const photo = card.querySelector(".product-image, .product-image-placeholder");
  pointer(h, "pointerdown", photo, { x: 150, y: 50 });
  assert.equal(card.classList.contains("is-tilting"), false, "a quick tap or a scroll start does not tilt");
  timers.splice(0).forEach((fn) => fn());
  assert.ok(card.classList.contains("is-tilting") && card.classList.contains("is-pressed"));
  assert.equal(card.style.getPropertyValue("--tilt-x"), "0.250");
  assert.equal(card.style.getPropertyValue("--tilt-y"), "-0.250");
  pointer(h, "pointerup", photo, { x: 150, y: 50 });
  assert.equal(card.classList.contains("is-tilting"), false);
  assert.equal(card.style.getPropertyValue("--tilt-x"), "0");
  pointer(h, "pointerdown", photo, { x: 100, y: 100 });
  pointer(h, "pointermove", photo, { x: 100, y: 130 });
  timers.splice(0).forEach((fn) => fn());
  assert.equal(card.classList.contains("is-tilting"), false, "a finger that moves is scrolling");
  pointer(h, "pointerdown", card.querySelector(".favorite-btn"), { x: 20, y: 20 });
  assert.equal(timers.length, 0, "buttons keep their own press feedback");
  h.dom.window.close();
});

test("the cursor tilts the card under it and lets go when it leaves", () => {
  const h = menuEnvironment();
  const card = h.$("#products-grid .product-card");
  card.querySelector(".product-image-wrap").getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  pointer(h, "pointermove", card.querySelector("h3"), { x: 0, y: 100, kind: "mouse" });
  assert.ok(card.classList.contains("is-tilting"));
  assert.equal(card.classList.contains("is-pressed"), false);
  assert.equal(card.style.getPropertyValue("--tilt-x"), "-0.500");
  assert.equal(card.style.getPropertyValue("--tilt-y"), "0.500");
  pointer(h, "pointermove", h.$("#products-grid"), { x: 400, y: 400, kind: "mouse" });
  assert.equal(card.classList.contains("is-tilting"), false);
  assert.equal(card.style.getPropertyValue("--tilt-y"), "0");
  h.dom.window.close();
});

test("featured and favorite sections are keyboard-accessible carousels while categories stay grids", () => {
  const h = menuEnvironment();
  h.w.eval(`products = [
    {id:"featured-1",name:"Latte",category:"Bebidas",price:50,active:true,activo:true,destacado:true,orden:1},
    {id:"featured-2",name:"Moka",category:"Bebidas",price:55,active:true,activo:true,destacado:true,orden:2},
    {id:"featured-3",name:"Chai",category:"Bebidas",price:45,active:true,activo:true,destacado:true,orden:3},
    {id:"favorite",name:"Pan",category:"Comida",price:30,active:true,activo:true,orden:4},
    {id:"regular",name:"Té",category:"Té",price:35,active:true,activo:true,orden:5}
  ];
  favoriteProductIds = new Set(["featured-1", "favorite"]);
  renderMenu();`);

  const sections = [...h.$("#products-grid").querySelectorAll(":scope > .category-group")];
  assert.deepEqual(sections.map((section) => section.querySelector("h3").textContent),
    ["Destacados", "Tus favoritos", "Bebidas", "Comida", "Té"]);
  const featured = h.$("#featured-section");
  const favorites = h.$("#favorites-section");
  const featuredTrack = featured.querySelector(".category-carousel-track");
  const favoritesTrack = favorites.querySelector(".category-carousel-track");
  assert.ok(featuredTrack && favoritesTrack);
  for (const track of [featuredTrack, favoritesTrack]) {
    assert.equal(track.getAttribute("role"), "region");
    assert.equal(track.getAttribute("aria-roledescription"), "carrusel");
    assert.equal(track.getAttribute("tabindex"), "-1", "non-overflowing rails are not an unnecessary tab stop");
  }
  assert.equal(featuredTrack.children.length, 3);
  assert.equal(favoritesTrack.children.length, 2);
  assert.equal(featured.querySelector(".product-card h3").textContent, "Latte");

  const ordinaryCategory = sections.find((section) => !section.classList.contains("product-carousel"));
  assert.ok(ordinaryCategory.querySelector(".category-products"));
  assert.equal(ordinaryCategory.querySelector(".category-products").classList.contains("category-carousel-track"), false);

  Object.defineProperties(featuredTrack, {
    clientWidth: { configurable: true, value: 300 },
    scrollWidth: { configurable: true, value: 540 },
  });
  featuredTrack.scrollTo = ({ left }) => {
    featuredTrack.scrollLeft = left;
    featuredTrack.dispatchEvent(new h.w.Event("scroll"));
  };
  h.w.eval('updateCarouselControls(document.querySelector("#featured-section .category-carousel-track"))');
  const controls = featured.querySelector(".carousel-controls");
  const previous = controls.querySelector('[data-carousel-direction="previous"]');
  const next = controls.querySelector('[data-carousel-direction="next"]');
  assert.equal(controls.hidden, false);
  assert.equal(featuredTrack.tabIndex, 0);
  assert.equal(previous.disabled, true);
  assert.equal(next.disabled, false);
  next.click();
  assert.ok(featuredTrack.scrollLeft > 0, "desktop next arrow scrolls the rail");
  assert.equal(previous.disabled, false);
  featuredTrack.dispatchEvent(new h.w.KeyboardEvent("keydown", {
    key: "ArrowLeft", bubbles: true, cancelable: true,
  }));
  assert.equal(featuredTrack.scrollLeft, 0, "left arrow key returns to the previous card");
  h.w.eval('openProductModal = (product) => { window.__openedProductId = product.id; }');
  featuredTrack.querySelector(".product-card").click();
  assert.equal(h.w.__openedProductId, "featured-1", "tapping a card still opens its detail");

  Object.defineProperties(favoritesTrack, {
    clientWidth: { configurable: true, value: 350 },
    scrollWidth: { configurable: true, value: 350 },
  });
  h.w.eval('updateCarouselControls(document.querySelector("#favorites-section .category-carousel-track"))');
  assert.equal(favorites.querySelector(".carousel-controls").hidden, true, "no arrows or scroll when all cards fit");
  h.dom.window.close();
});

test("featured and favorite carousels use native horizontal touch scrolling and snap without changing category grids", () => {
  const css = read("menu-experience.css");
  assert.match(css, /category-products\.category-carousel-track\s*\{[^}]*overflow-x:\s*auto/s);
  assert.match(css, /category-products\.category-carousel-track\s*\{[^}]*scroll-snap-type:\s*x proximity/s);
  assert.match(css, /category-products\.category-carousel-track\s*\{[^}]*overscroll-behavior-x:\s*contain/s);
  assert.match(css, /category-products\.category-carousel-track\s*\{[^}]*touch-action:\s*pan-x pan-y/s);
  assert.match(css, /category-carousel-track::-webkit-scrollbar\s*\{\s*display:\s*none/);
  assert.match(css, /category-carousel-track\s*>\s*\.product-card\s*\{[^}]*flex:\s*0 0 auto/s);
  assert.match(css, /category-carousel-track\s*>\s*\.product-card\s*\{[^}]*width:\s*156px/s);
  assert.match(css, /category-carousel-track\s*>\s*\.product-card\s*\{[^}]*scroll-snap-align:\s*start/s);
  assert.match(css, /@media\s*\(hover:\s*hover\)\s*and\s*\(pointer:\s*fine\)\s*and\s*\(min-width:\s*720px\)/);
});

test("category indicator follows the tapped chip, holds it during the glide and survives re-renders", () => {
  const h = menuEnvironment();
  const bar = h.$("#category-chips");
  const indicator = bar.firstElementChild;
  assert.ok(indicator.classList.contains("chip-indicator"));
  const chip = [...bar.querySelectorAll(".category-chip")].find((item) => item.textContent === "Té");
  Object.defineProperties(chip, { offsetLeft: { value: 120 }, offsetWidth: { value: 64 } });
  chip.click();
  assert.ok(chip.classList.contains("active"));
  assert.equal(indicator.style.width, "64px");
  assert.equal(indicator.style.transform, "translateX(120px)");
  assert.equal(h.w.MilaMotion.categoryLocked(), true);
  assert.equal(h.$(`#${chip.dataset.section}`).scrolledIntoView, true);
  h.w.eval("renderMenu()");
  assert.equal(bar.querySelector(".category-chip.active").dataset.section, chip.dataset.section);
  assert.equal(bar.querySelectorAll(".chip-indicator").length, 1);
  h.dom.window.close();
});

test("wallet counts to the new balance, shows the difference and waits until Mi cuenta is open", async () => {
  const h = environment();
  h.fixture.profiles.push({ id: "customer", name: "Prueba", phone: "0000000000", wallet_balance: 35.5, is_admin: false });
  await h.w.eval("refreshWalletUI()");
  assert.equal(h.$("#wallet-balance").textContent, "35.50");
  assert.equal(h.$("#home-wallet-balance").textContent, "35.50");
  assert.equal(h.$(".wallet-delta"), null, "nothing plays while Mi cuenta is closed");
  h.$('.tab[data-tab="cuenta"]').click();
  await h.flush();
  assert.equal(h.$("#wallet-balance").textContent, "35.50");
  assert.equal(h.$(".wallet-delta").textContent, "+$35.50");
  h.w.MilaMotion.walletChanged(h.$("#wallet-balance"), 35.5, 30.5);
  assert.equal(h.$("#wallet-balance").textContent, "30.50");
  assert.equal(h.$(".wallet-delta").textContent, "−$5.00");
  assert.ok(h.$(".wallet-delta").classList.contains("is-negative"));
  assert.deepEqual(h.errors, []);
  h.dom.window.close();
});

test("home shortcuts keep the wallet current and open the existing customer panels", async () => {
  const h = environment();
  h.fixture.profiles.push({ id: "customer", name: "Prueba", phone: "0000000000", wallet_balance: 12.25, is_admin: false });
  await h.w.eval('products = [{id:"p",name:"Latte",category:"Café",price:50,active:true,activo:true,destacado:true}]; favoriteProductIds = new Set(["p"]); renderMenu();');
  await h.w.eval("refreshWalletUI()");

  assert.equal(h.$("#home-wallet-balance").textContent, "12.25");
  assert.equal(h.$("#customer-bottom-nav").querySelectorAll("[data-customer-action]").length, 5);
  h.$('#customer-bottom-nav [data-customer-action="featured"]').click();
  assert.equal(h.$("#featured-section").scrolledIntoView, true);
  assert.ok(h.$('#customer-bottom-nav [data-customer-action="featured"]').classList.contains("is-active"));

  h.$('#customer-bottom-nav [data-customer-action="favorites"]').click();
  assert.equal(h.$("#favorites-section").scrolledIntoView, true);
  assert.ok(h.$('#customer-bottom-nav [data-customer-action="favorites"]').classList.contains("is-active"));

  h.$('#customer-bottom-nav [data-customer-action="account"]').click();
  await h.flush();
  assert.ok(h.$("#view-cuenta").classList.contains("active"));
  assert.ok(h.$("#menu-search-bar").classList.contains("hidden"));
  assert.ok(h.$("#category-chips").classList.contains("hidden"));

  h.$('#customer-bottom-nav [data-customer-action="menu"]').click();
  assert.ok(h.$("#view-menu").classList.contains("active"));
  assert.ok(h.$('#customer-bottom-nav [data-customer-action="menu"]').classList.contains("is-active"));
  h.$("#bottom-nav-cart").click();
  assert.equal(h.$("#toast").textContent, "Tu carrito está vacío");
  assert.deepEqual(h.errors, []);
  h.dom.window.close();
});

test("adding to cart flies the product into the visible cart and bumps it without touching the cart", async () => {
  const h = environment();
  const animations = [];
  h.w.Element.prototype.animate = function(keyframes, options) {
    const animation = { element: this, keyframes, options, onfinish: null, oncancel: null, cancel() {} };
    animations.push(animation);
    return animation;
  };
  // jsdom has no layout: describe the boxes the flight connects.
  const floating = h.$("#floating-cart");
  floating.getClientRects = () => [{}];
  Object.defineProperties(floating, { offsetLeft: { value: 300 }, offsetTop: { value: 800 }, clientLeft: { value: 1 }, clientTop: { value: 1 } });
  Object.defineProperties(floating.querySelector(".floating-cart-icon"), {
    offsetLeft: { value: 18 }, offsetTop: { value: 17 }, offsetWidth: { value: 21 }, offsetHeight: { value: 21 },
  });
  h.w.eval(`openProductModal(${JSON.stringify(product())})`);
  await h.flush();
  h.$('[data-option-id="oat"]').click();
  const add = h.$("#sheet-add");
  add.getClientRects = () => [{}];
  add.getBoundingClientRect = () => ({ left: 20, top: 780, width: 300, height: 54 });
  add.click();
  assert.equal(h.w.eval("cart.length"), 1);
  assert.equal(h.$("#floating-cart-count").textContent, "1");
  const flyer = h.$(".cart-flyer");
  assert.ok(flyer, "the product flies toward the cart");
  assert.equal(flyer.style.left, "170px");
  assert.equal(flyer.style.top, "807px");
  const across = animations.find((animation) => animation.element === flyer);
  const flight = animations.find((animation) => animation.element === flyer.firstElementChild);
  assert.equal(across.keyframes.at(-1).translate, "159.5px 0");
  assert.equal(flight.keyframes.at(-1).translate, "0 21.5px");
  flight.onfinish();
  assert.equal(h.$(".cart-flyer"), null);
  assert.ok(animations.some((animation) => animation.element === floating && animation.keyframes.some((frame) => frame.scale === 1.1)));
  assert.equal(h.$("#modal-product").classList.contains("hidden"), true);
  h.dom.window.close();
});

test("a balance change found while Mi cuenta was closed still plays if the tab's own refresh lands first", () => {
  const h = environment();
  const balance = h.$("#wallet-balance");
  h.w.MilaMotion.walletChanged(balance, 0, 10);
  assert.equal(h.$(".wallet-delta"), null);
  h.$("#view-menu").classList.remove("active");
  h.$("#view-cuenta").classList.add("active");
  h.w.MilaMotion.walletChanged(balance, 10, 10);
  assert.equal(h.$(".wallet-delta").textContent, "+$10.00");
  assert.equal(balance.textContent, "10.00");
  h.dom.window.close();
});

test("the menu shows names, categories and descriptions exactly as they were written", () => {
  const h = environment();
  const written = '<b data-x>Té & "Pan"</b>';
  h.fixture.sample = { ...product(), name: written, category: written, description: written };
  h.w.sample = h.fixture.sample;
  const card = h.w.eval("renderProductCard(sample)");
  assert.equal(card.querySelector("[data-x]"), null);
  assert.equal(card.querySelector("h3").textContent, written);
  assert.equal(card.querySelector(".cat").textContent, written);
  assert.equal(card.querySelector(".desc").textContent, written);
  assert.equal(card.querySelector(".quick-add-btn").getAttribute("aria-label"), `Agregar ${written} al carrito`);
  const empty = h.w.eval("renderProductCard({...sample, description: null})");
  assert.equal(empty.querySelector(".desc").textContent, "");
  h.dom.window.close();
});

test("the order confirmation and the wallet history show text exactly as it was written", async () => {
  const h = environment();
  const written = '<b data-x>Té & "Pan"</b>';
  h.w.sample = { items: [{ qty: 1, name: written, price: 50 }], subtotal: 50, total: 50, payment_method: written };
  h.w.eval("showOrderConfirmation(sample)");
  assert.equal(h.$("#ticket-detail [data-x]"), null);
  assert.ok(h.$("#ticket-detail").textContent.includes(written));
  h.fixture.transactions = [{ user_id: "customer", type: written, amount: 1, created_at: new Date().toISOString() }];
  await h.w.eval("loadTransactions()");
  assert.equal(h.$("#transactions-list [data-x]"), null);
  assert.equal(h.$("#transactions-list .tx-type").textContent, written);
  h.dom.window.close();
});

test("the dashboard shows customer and delivery data exactly as they were written", () => {
  const h = environment(true);
  const written = '<b data-x>Té & "Pan"</b>';
  h.w.sample = { id: "order-1", user_id: "u", status: "pending", total: 50, created_at: new Date().toISOString(),
    delivery_type: "delivery", payment_method: written, fraccionamiento: written, calle: written, numero: written,
    referencias: written, alergias: written };
  h.w.person = { name: written, phone: written };
  h.w.eval(`allOrders = [sample]; profileMap.set("u", person); productMap.set("p", {name: person.name});
    orderItemsMap.set("order-1", [{quantity: 1, product_id: "p", unit_price: 50}]); renderOrders();`);
  const card = h.$("#orders-list .order-card");
  assert.equal(card.querySelector("[data-x]"), null);
  // Nombre, teléfono, producto, pago, cuatro datos de dirección y alergias.
  assert.equal(card.textContent.split(written).length - 1, 9);
  assert.equal(card.querySelector('[data-order-action="stage"]').dataset.orderId, "order-1");
  h.dom.window.close();
});

test("a changed price updates the cart and waits for a new confirmation", async () => {
  const h = environment();
  h.fixture.option_groups[0].obligatorio = false;
  h.w.eval(`const p = ${JSON.stringify(product())}; addProductToCart(p,2); openCart();`);
  h.fixture.products[0].price = 60;
  h.fixture.rpc = {crear_pedido: () => ({ok:false,cambio:true,error:"Cambió un precio del menú."})};
  await h.w.eval("handleCheckout()");
  assert.equal(h.$("#cart-total").textContent,"$120.00");
  assert.match(h.$("#checkout-error").textContent,/Cambió un precio/);
  assert.equal(h.w.eval("cart.length"),1);
  assert.ok(h.$("#modal-ticket").classList.contains("hidden"));
  h.dom.window.close();
});

test("guest mode shows the invitation and hides wallet, history and favorites writes", () => {
  const h = environment();
  h.w.eval('currentUser = {id:null,guest:true,name:"Invitado",phone:"",wallet_balance:0}; applyAccountMode();');
  assert.ok(h.$("#app").classList.contains("is-guest"));
  assert.equal(h.$("#guest-fields").classList.contains("hidden"),false);
  assert.ok(h.$("#cart-cashback-row").classList.contains("hidden"));
  h.w.eval('toggleFavorite({id:"p"}, document.createElement("button"))');
  assert.match(h.$("#toast").textContent,/Entra con tu correo/);
  assert.equal(h.calls.some((call) => call.table === "favorites"),false);
  h.dom.window.close();
});

test("the dashboard opens with the email session and joins an administrator only with their PIN", async () => {
  const h = environment(true);
  h.w.eval("adminId = null; adminPin = null;");
  h.fixture.session = {user:{id:"auth-a"}};
  h.fixture.rpc = {
    mi_cuenta: () => ({ok:true,data:null}),
    vincular_admin: ({p_pin}) => p_pin === "good" ? {ok:true,data:{id:"boss",name:"Dueña",is_admin:true}} : {ok:false,error:"Teléfono o PIN incorrecto"},
  };
  await h.w.eval("initDashboard()");
  assert.equal(h.$("#admin-link-form").classList.contains("hidden"),false);
  assert.ok(h.$("#pin-form").classList.contains("hidden"));
  const join = async (pin) => {
    h.$("#admin-link-phone").value = "1234567890";
    h.$("#admin-link-pin").value = pin;
    h.$("#admin-link-form").dispatchEvent(new h.w.Event("submit",{cancelable:true}));
    await h.flush();
  };
  await join("bad");
  assert.match(h.$("#admin-link-error").textContent,/incorrecto/);
  assert.equal(h.w.eval("adminId"),null);
  await join("good");
  assert.equal(h.w.eval("adminId"),"boss");
  assert.equal(h.$("#pin-form").classList.contains("hidden"),false);
  h.dom.window.close();
});

test("the dashboard lists accounts to confirm and resolves them with the PIN", async () => {
  const h = environment(true);
  let pending = [{id:"r1",codigo:"048213",nombre:'<b data-x>Ana</b>',telefono:"1234567890",correo:"ana@correo.com",cambia_correo:false}];
  h.fixture.rpc = {
    admin_account_requests: () => ({ok:true,data:pending}),
    admin_resolve_account_request: () => { pending = []; return {ok:true,data:{}}; },
  };
  await h.w.eval("loadAccountRequests()");
  assert.equal(h.$("#account-requests").classList.contains("hidden"),false);
  assert.equal(h.$("#account-requests-list [data-x]"),null);
  assert.match(h.$("#account-requests-list").textContent,/048213/);
  h.$('[data-request-approve="true"]').click();
  await h.flush();
  const call = h.rpcCalls.find((row) => row.name === "admin_resolve_account_request").args;
  assert.equal(call.p_request_id,"r1");
  assert.equal(call.p_aprobar,true);
  assert.equal(call.p_pin,"123456");
  assert.ok(h.$("#account-requests").classList.contains("hidden"));
  h.dom.window.close();
});

test("guest orders show the guest's own name and phone in the dashboard", () => {
  const h = environment(true);
  h.w.eval(`allOrders = [{id:"g1",user_id:"shared",status:"pending",total:50,created_at:new Date().toISOString(),cliente_nombre:"Leo",cliente_telefono:"5551112222"}];
    profileMap.set("shared",{name:"Invitado",phone:"invitado"}); renderOrders();`);
  assert.match(h.$("#orders-list").textContent,/Leo · 5551112222\s+Invitado/);
  h.dom.window.close();
});

test("the dashboard shows the balance used and what is left to charge", () => {
  const h = environment(true);
  h.w.eval(`allOrders = [{id:"w1",user_id:"u",status:"pending",total:95,wallet_used:35,created_at:new Date().toISOString()}]; renderOrders();`);
  const text = h.$("#orders-list").textContent;
  assert.match(text,/Saldo usado\s*-\$35\.00/);
  assert.match(text,/Por cobrar\s*\$60\.00/);
  h.dom.window.close();
});
