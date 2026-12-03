const API = "https://api.telegram.org/bot";

const ORES = ["Камень", "Уголь", "Железо", "Золото", "Алмаз"];

const EVENTS = {
  rainbow: "🌈 Радужный ивент",
  falling: "☄️ Падающая руда",
  ritual: "🔮 Ритуал руды"
};

async function tg(env, method, data) {
  const r = await fetch(`${API}${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  return r.json();
}

async function send(env, id, text, keyboard) {
  const data = { chat_id: id, text, parse_mode: "HTML" };
  if (keyboard) data.reply_markup = keyboard;
  return tg(env, "sendMessage", data);
}

async function dbSetting(db, key, fallback = "") {
  const r = await db.prepare(
    "SELECT value FROM settings WHERE key=?"
  ).bind(key).first();
  return r?.value ?? fallback;
}

async function setSetting(db, key, value) {
  await db.prepare(`
    INSERT INTO settings(key,value) VALUES(?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).bind(key, String(value)).run();
}

async function register(db, user) {
  await db.prepare(`
    INSERT INTO players(user_id,username)
    VALUES(?,?)
    ON CONFLICT(user_id) DO UPDATE SET username=excluded.username
  `).bind(user.id, user.username || user.first_name || "Player").run();
}

async function addOre(db, id, ore, amount = 1) {
  await db.prepare(`
    INSERT INTO inventory(user_id,item_name,quantity)
    VALUES(?,?,?)
    ON CONFLICT(user_id,item_name)
    DO UPDATE SET quantity=quantity+excluded.quantity
  `).bind(id, ore, amount).run();
}

async function getOre(db, id, ore) {
  const r = await db.prepare(`
    SELECT quantity FROM inventory
    WHERE user_id=? AND item_name=?
  `).bind(id, ore).first();
  return r?.quantity || 0;
}

async function removeOre(db, id, ore, amount) {
  const r = await db.prepare(`
    UPDATE inventory SET quantity=quantity-?
    WHERE user_id=? AND item_name=? AND quantity>=?
  `).bind(amount, id, ore, amount).run();
  return r.meta.changes > 0;
}

function adminMenu() {
  return {
    inline_keyboard: [
      [{text:"📢 Global Message",callback_data:"broadcast"}],
      [{text:"🏷️ Change Owner Tag",callback_data:"tag"}],
      [{text:"📋 Launch Update",callback_data:"launch_update"}],
      [{text:"✏️ Change Update Text",callback_data:"update_text"}],
      [{text:"🎉 Launch Event",callback_data:"events"}],
      [{text:"👹 Launch Monster",callback_data:"monster"}],
      [{text:"📊 Statistics",callback_data:"stats"}]
    ]
  };
}

function eventMenu() {
  return {
    inline_keyboard: [
      [{text:"🌈 Rainbow",callback_data:"event_rainbow"}],
      [{text:"☄️ Falling Ore",callback_data:"event_falling"}],
      [{text:"🔮 Ore Ritual",callback_data:"event_ritual"}],
      [{text:"⛔ Stop All",callback_data:"event_stop"}],
      [{text:"⬅️ Back",callback_data:"home"}]
    ]
  };
}

async function session(db, id, action) {
  await db.prepare(`
    INSERT INTO admin_sessions(user_id,action)
    VALUES(?,?)
    ON CONFLICT(user_id) DO UPDATE SET action=excluded.action
  `).bind(id, action).run();
}

async function clearSession(db, id) {
  await db.prepare(
    "DELETE FROM admin_sessions WHERE user_id=?"
  ).bind(id).run();
}

function durationSeconds(value) {
  const m = /^(\d+):([0-2]\d):([0-5]\d)$/.exec(value);
  if (!m || Number(m[2]) > 23) return null;
  const seconds = Number(m[1])*86400 + Number(m[2])*3600 + Number(m[3])*60;
  return seconds > 0 ? seconds : null;
}

async function launchEvent(db, type, duration) {
  const seconds = durationSeconds(duration);
  if (!seconds) return false;

  const old = await db.prepare(
    "SELECT run_id FROM events WHERE event_type=?"
  ).bind(type).first();

  const runId = (old?.run_id || 0) + 1;
  const ends = Math.floor(Date.now()/1000) + seconds;

  await db.prepare(`
    INSERT INTO events(event_type,active,ends_at,multiplier,run_id)
    VALUES(?,1,?,1,?)
    ON CONFLICT(event_type) DO UPDATE SET
    active=1,ends_at=excluded.ends_at,
    multiplier=1,run_id=excluded.run_id
  `).bind(type, ends, runId).run();

  return true;
}

async function activeEvent(db, type) {
  const e = await db.prepare(
    "SELECT * FROM events WHERE event_type=? AND active=1"
  ).bind(type).first();

  if (!e) return null;

  if (e.ends_at <= Math.floor(Date.now()/1000)) {
    await db.prepare(
      "UPDATE events SET active=0 WHERE event_type=?"
    ).bind(type).run();
    return null;
  }
  return e;
}

async function broadcast(env, db, text) {
  const rows = await db.prepare(
    "SELECT user_id FROM players"
  ).all();

  const tag = await dbSetting(db, "owner_tag", "OWNER");
  let count = 0;

  for (const row of rows.results) {
    try {
      await send(env, row.user_id, `🏷️ [${tag}]\n\n${text}`);
      count++;
    } catch (_) {}
  }
  return count;
}

async function statistics(db) {
  const p = await db.prepare(
    "SELECT COUNT(*) total FROM players"
  ).first();

  const o = await db.prepare(
    "SELECT COALESCE(SUM(quantity),0) total FROM inventory"
  ).first();

  const e = await db.prepare(
    "SELECT COUNT(*) total FROM events WHERE active=1 AND ends_at>?"
  ).bind(Math.floor(Date.now()/1000)).first();

  const m = await db.prepare(
    "SELECT active,hp FROM monster WHERE id=1"
  ).first();

  return `📊 <b>THE MINE Statistics</b>
👥 Players: ${p.total}
⛏️ Ore: ${o.total}
🎉 Active events: ${e.total}
👹 Monster: ${m?.active ? m.hp+" HP" : "Inactive"}`;
}

async function mine(env, db, user) {
  const now = Math.floor(Date.now()/1000);
  const p = await db.prepare(
    "SELECT last_mine FROM players WHERE user_id=?"
  ).bind(user.id).first();

  if (now - (p?.last_mine || 0) < 3) {
    return send(env,user.id,"⏳ Подожди 3 секунды.");
  }

  await db.prepare(
    "UPDATE players SET last_mine=? WHERE user_id=?"
  ).bind(now,user.id).run();

  const mult = Math.max(1,Number(await dbSetting(db,"multiplier","1")) || 1);
  const ore = ORES[Math.floor(Math.random()*ORES.length)];
  await addOre(db,user.id,ore,mult);

  let result = `⛏️ Ты добыл ${ore} ×${mult}`;

  const rainbow = await activeEvent(db,"rainbow");
  if (rainbow && Math.random()<0.30) {
    await addOre(db,user.id,"Радужная руда",1);
    result += "\n🌈 Радужная руда ×1!";
  }

  const falling = await activeEvent(db,"falling");
  if (falling && Math.random()<0.15) {
    const claim = await db.prepare(`
      SELECT amount FROM event_claims
      WHERE user_id=? AND event_type='falling' AND run_id=?
    `).bind(user.id,falling.run_id).first();

    if ((claim?.amount || 0)<2) {
      await addOre(db,user.id,"Падающая руда",1);
      await db.prepare(`
        INSERT INTO event_claims(user_id,event_type,run_id,amount)
        VALUES(?,'falling',?,1)
        ON CONFLICT(user_id,event_type,run_id)
        DO UPDATE SET amount=amount+1
      `).bind(user.id,falling.run_id).run();
      result += "\n☄️ Выпала падающая руда!";
    }
  }

  return send(env,user.id,result);
}

async function ritual(env,db,user) {
  const event = await activeEvent(db,"ritual");
  if (!event) return send(env,user.id,"🔮 Ритуал сейчас не активен.");

  const claim = await db.prepare(`
    SELECT amount FROM event_claims
    WHERE user_id=? AND event_type='ritual' AND run_id=?
  `).bind(user.id,event.run_id).first();

  if (claim?.amount) return send(env,user.id,"Ты уже проводил ритуал.");

  if (await getOre(db,user.id,"Золото")<3) {
    return send(env,user.id,"Нужно 3 золотые руды.");
  }

  if (!await removeOre(db,user.id,"Золото",3)) {
    return send(env,user.id,"Не удалось выполнить обмен.");
  }

  await addOre(db,user.id,"Алмаз",1);
  await db.prepare(`
    INSERT INTO event_claims(user_id,event_type,run_id,amount)
    VALUES(?,'ritual',?,1)
  `).bind(user.id,event.run_id).run();

  return send(env,user.id,"🔮 Ты отдал 3 золота и получил 1 алмаз!");
}

async function attack(env,db,user) {
  const m = await db.prepare(
    "SELECT * FROM monster WHERE id=1"
  ).first();

  const now = Math.floor(Date.now()/1000);
  if (!m?.active || m.ends_at<=now) {
    await db.prepare("UPDATE monster SET active=0 WHERE id=1").run();
    return send(env,user.id,"👹 Монстр не активен.");
  }

  const key = `monster_hit_${user.id}`;
  const last = Number(await dbSetting(db,key,"0"));

  if (now-last<5) return send(env,user.id,"⏳ Подожди 5 секунд.");

  await setSetting(db,key,String(now));

  const hp = Math.max(0,m.hp-1);
  await db.prepare(
    "UPDATE monster SET hp=?,active=? WHERE id=1"
  ).bind(hp,hp>0?1:0).run();

  if (hp===0) {
    const rows = await db.prepare("SELECT user_id FROM players").all();
    const mult = Math.max(1,Number(await dbSetting(db,"multiplier","1")) || 1);
    const reward = Math.min(160,10*mult);

    for (const row of rows.results) {
      await addOre(db,row.user_id,"Руда монстра",reward);
    }

    return send(env,user.id,`💥 Монстр побеждён! Награда каждому: ${reward}.`);
  }

  return send(env,user.id,`⚔️ Удар! Осталось ${hp}/25 HP.`);
}

async function adminAction(env,db,user,data) {
  if (String(user.id)!==String(env.OWNER_ID)) return;

  if (data==="home") {
    return send(env,user.id,"⛏️ <b>Owner Panel</b>",adminMenu());
  }

  if (data==="broadcast" || data==="tag" || data==="update_text") {
    await session(db,user.id,data);
    const messages = {
      broadcast:"📢 Отправь текст для рассылки.",
      tag:"🏷️ Отправь новый Owner Tag.",
      update_text:"✏️ Отправь новый текст обновления."
    };
    return send(env,user.id,messages[data]);
  }

  if (data==="launch_update") {
    const text = await dbSetting(db,"update_text","Обновление скоро!");
    const count = await broadcast(env,db,"📋 UPDATE\n"+text);
    return send(env,user.id,`Обновление отправлено: ${count} игрокам.`);
  }

  if (data==="events") {
    return send(env,user.id,"🎉 Выбери ивент:",eventMenu());
  }

  if (data.startsWith("event_")) {
    const type = data.slice(6);
    if (type==="stop") {
      await db.prepare("UPDATE events SET active=0").run();
      return send(env,user.id,"⛔ Все ивенты остановлены.");
    }

    if (!EVENTS[type]) return;
    await session(db,user.id,"duration:"+type);
    return send(env,user.id,
      `${EVENTS[type]}\nВведи длительность ДД:ЧЧ:ММ. Например 02:05:30`);
  }

  if (data==="monster") {
    const old = await db.prepare(
      "SELECT run_id FROM monster WHERE id=1"
    ).first();

    await db.prepare(`
      UPDATE monster SET active=1,hp=25,ends_at=?,run_id=?
      WHERE id=1
    `).bind(Math.floor(Date.now()/1000)+86400,(old?.run_id||0)+1).run();

    return send(env,user.id,"👹 Монстр появился! 25 HP. Команда /attack.");
  }

  if (data==="stats") {
    return send(env,user.id,await statistics(db));
  }
}

async function handleText(env,db,user,text) {
  const s = await db.prepare(
    "SELECT action FROM admin_sessions WHERE user_id=?"
  ).bind(user.id).first();

  if (s && String(user.id)===String(env.OWNER_ID)) {
    await clearSession(db,user.id);

    if (s.action==="broadcast") {
      const count = await broadcast(env,db,text);
      return send(env,user.id,`📢 Отправлено: ${count}`);
    }

    if (s.action==="tag") {
      await setSetting(db,"owner_tag",text.slice(0,40));
      return send(env,user.id,"🏷️ Owner Tag изменён.");
    }

    if (s.action==="update_text") {
      await setSetting(db,"update_text",text.slice(0,3000));
      return send(env,user.id,"✏️ Текст обновления сохранён.");
    }

    if (s.action.startsWith("duration:")) {
      const type = s.action.split(":")[1];
      if (!await launchEvent(db,type,text.trim())) {
        await session(db,user.id,s.action);
        return send(env,user.id,"❌ Неверный формат. Пример: 02:05:30");
      }
      return send(env,user.id,`${EVENTS[type]} запущен!`);
    }
  }

  if (text==="/start") {
    return send(env,user.id,
      "⛏️ <b>THE MINE</b>\n/mine — добыча\n/inventory — инвентарь\n/ritual — ритуал\n/attack — атака монстра");
  }

  if (text==="/mine") return mine(env,db,user);

  if (text==="/inventory") {
    const rows = await db.prepare(`
      SELECT item_name,quantity FROM inventory
      WHERE user_id=? AND quantity>0
    `).bind(user.id).all();

    return send(env,user.id,
      "🎒 <b>Инвентарь</b>\n"+
      (rows.results.map(x=>`${x.item_name}: ${x.quantity}`).join("\n") || "Пусто."));
  }

  if (text==="/ritual") return ritual(env,db,user);
  if (text==="/attack") return attack(env,db,user);

  if (text==="/admin") {
    if (String(user.id)!==String(env.OWNER_ID)) return;
    return send(env,user.id,"⛏️ <b>Owner Panel</b>",adminMenu());
  }

  if (text.startsWith("/multiplier ")) {
    if (String(user.id)!==String(env.OWNER_ID)) return;
    const value = Number(text.split(/\s+/)[1]);
    if (![1,2,3,6,10,16].includes(value)) {
      return send(env,user.id,"Допустимые значения: 1, 2, 3, 6, 10, 16.");
    }
    await setSetting(db,"multiplier",String(value));
    return send(env,user.id,`Множитель установлен: x${value}`);
  }
}

export default {
  async fetch(request,env) {
    if (request.method!=="POST") {
      return new Response("THE MINE is running.");
    }

    if (!env.BOT_TOKEN || !env.OWNER_ID || !env.DB) {
      return new Response("Missing configuration",{status:500});
    }

    try {
      const update = await request.json();

      if (update.callback_query) {
        const q = update.callback_query;
        await tg(env,"answerCallbackQuery",{callback_query_id:q.id});
        await register(env.DB,q.from);
        await adminAction(env,env.DB,q.from,q.data);
      }

      if (update.message?.from && update.message?.text) {
        const user = update.message.from;
        await register(env.DB,user);
        await handleText(env,env.DB,user,update.message.text.trim());
      }

      return new Response("OK");
    } catch (error) {
      console.error(error);
      return new Response("Internal error",{status:500});
    }
  }
};
