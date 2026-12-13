const MAX_MESSAGE = 4000;
const TYPES = new Set(["basic","high","expanded","heads_up","ongoing","grouped","messaging","call","media","progress","reminder","direct_action"]);
const CHANNELS = new Set(["default","high","messages","calls","media","reminders"]);
const AUDIENCES = new Set(["all","guests","registered","single"]);
const VISIBILITIES = new Set(["public","private","secret"]);
const PRIORITIES = new Set(["min","low","default","high","max"]);

async function ensureNotificationSchema(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL, message TEXT NOT NULL, payload_json TEXT NOT NULL, audience TEXT NOT NULL, scheduled_at INTEGER, expires_at INTEGER, status TEXT NOT NULL DEFAULT 'queued', created_at INTEGER NOT NULL, delivered_at INTEGER)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS notifications_recipient_idx ON notifications(recipient_user_id,created_at DESC)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS notifications_creator_idx ON notifications(created_by,created_at DESC)").run();
}

function canManage(user) {
  return Number(user?.account_number) === 0 || Number(user?.account_number) === 1;
}

function safeText(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export async function queueNotificationEvent({db,crypto,senderId,recipientId,title,message,payload}) {
  await ensureNotificationSchema(db);
  const now=Date.now();
  await db.prepare("INSERT INTO notifications(id,created_by,recipient_user_id,title,message,payload_json,audience,scheduled_at,expires_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .bind(crypto.randomUUID(),senderId,recipientId,String(title).slice(0,120),String(message).slice(0,4000),JSON.stringify(payload||{}),"single",null,null,"queued",now).run();
}

export async function handleNotificationsRoute({request, env, db, session, consumeRateLimit, readJson, json, crypto}) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/api/notifications/")) return null;
  await ensureNotificationSchema(db);
  const user = session.user;

  if (request.method === "GET" && path === "/api/notifications/config") {
    return json(request,env,{
      configVersion:1,
      pollIntervalSeconds:30,
      types:[...TYPES],
      channels:[...CHANNELS],
      events:["message","friend_request","incoming_call","missed_call","account_event","mention"],
      capabilities:{genericPayloads:true,serverConfigSync:true,pushProvider:"none",backgroundPolling:true}
    });
  }

  if (request.method === "GET" && path === "/api/notifications/inbox") {
    const now = Date.now();
    await db.prepare("UPDATE notifications SET status='queued' WHERE recipient_user_id=? AND status='scheduled' AND scheduled_at IS NOT NULL AND scheduled_at<=?")
      .bind(user.id,now).run();
    const rows = await db.prepare(
      "SELECT n.id,n.title,n.message,n.payload_json,n.scheduled_at,n.expires_at,n.status,n.created_at," +
      "sender.id AS sender_id,sender.username AS sender_name,sender.account_number AS sender_account_id," +
      "(SELECT data_json FROM user_data WHERE user_id=sender.id AND type='profile' ORDER BY updated_at DESC LIMIT 1) AS sender_profile_json " +
      "FROM notifications n JOIN users sender ON sender.id=n.created_by " +
      "WHERE n.recipient_user_id=? AND n.status='queued' AND (n.scheduled_at IS NULL OR n.scheduled_at<=?) " +
      "AND (n.expires_at IS NULL OR n.expires_at>?) ORDER BY n.created_at ASC LIMIT 100"
    ).bind(user.id,now,now).all();

    const notifications = (rows.results||[]).map(row => {
      let profile = {};
      try {
        profile = row.sender_profile_json ? JSON.parse(row.sender_profile_json) : {};
      } catch {
        profile = {};
      }
      const avatar = typeof profile.avatar === "string" &&
        /^data:image\\/(png|jpeg|jpg|webp|gif);base64,/i.test(profile.avatar) &&
        profile.avatar.length <= 1500000
          ? profile.avatar
          : null;
      const payload = JSON.parse(row.payload_json || "{}");
      payload.senderName = row.sender_name || "All World";
      payload.senderId = row.sender_id;
      payload.senderAccountId = row.sender_account_id == null ? null : Number(row.sender_account_id);
      if (avatar) payload.senderAvatar = avatar;
      return {
        id: row.id,
        title: row.title,
        message: row.message,
        scheduled_at: row.scheduled_at,
        expires_at: row.expires_at,
        status: row.status,
        created_at: row.created_at,
        senderId: row.sender_id,
        senderName: row.sender_name || "All World",
        senderAccountId: row.sender_account_id == null ? null : Number(row.sender_account_id),
        senderAvatar: avatar,
        payload
      };
    });
    return json(request,env,{notifications});
  }

  if (request.method === "POST" && path === "/api/notifications/ack") {
    let body;
    try { body = await readJson(request); } catch { return json(request,env,{error:"Ungültige Bestätigung."},400); }
    const ids = Array.isArray(body.ids)
      ? [...new Set(body.ids.filter(id=>typeof id==="string" && /^[A-Za-z0-9-]{1,80}$/.test(id)))].slice(0,100)
      : [];
    if (!ids.length) return json(request,env,{error:"Keine gültigen Benachrichtigungs-IDs."},400);
    if (!(await consumeRateLimit(request,env,"notification-ack",user.id,120))) return json(request,env,{error:"Zu viele Bestätigungen. Bitte warte kurz."},429);
    const statements = ids.map(id=>db.prepare("UPDATE notifications SET status='delivered',delivered_at=? WHERE id=? AND recipient_user_id=? AND status='queued'")
      .bind(Date.now(),id,user.id));
    const results = await db.batch(statements);
    const delivered = results.reduce((sum,result)=>sum+Number(result.meta?.changes||0),0);
    return json(request,env,{ok:true,delivered});
  }

  if (!canManage(user)) return json(request,env,{error:"Nur Owner (ID 0) und Admin (ID 1) dürfen die Benachrichtigungsverwaltung verwenden."},403);

  if (request.method === "GET" && path === "/api/notifications/recipients") {
    const rows = await db.prepare("SELECT id,username,account_number,role FROM users ORDER BY account_number ASC,username ASC LIMIT 1000").all();
    return json(request,env,{accounts:(rows.results||[]).map(row=>({userId:row.id,username:row.username,accountId:Number(row.account_number),role:String(row.role||"member"),guest:String(row.role||"") === "guest"}))});
  }

  if (request.method === "GET" && path === "/api/notifications/outbox") {
    const rows = await db.prepare("SELECT n.id,n.title,n.message,n.audience,n.scheduled_at,n.expires_at,n.status,n.created_at,u.username AS recipient,u.account_number AS recipient_account_id FROM notifications n JOIN users u ON u.id=n.recipient_user_id WHERE n.created_by=? ORDER BY n.created_at DESC LIMIT 150").bind(user.id).all();
    return json(request,env,{notifications:rows.results||[]});
  }

  if (request.method === "POST" && path === "/api/notifications/send") {
    let body;
    try { body=await readJson(request); } catch { return json(request,env,{error:"Ungültige Benachrichtigungsdaten."},400); }
    if (!(await consumeRateLimit(request,env,"notification-send",user.id,30))) return json(request,env,{error:"Zu viele Benachrichtigungen. Bitte warte kurz."},429);
    const title=safeText(body.title,120), message=safeText(body.message,MAX_MESSAGE);
    const type=TYPES.has(body.type)?body.type:"basic";
    const channel=CHANNELS.has(body.channel)?body.channel:"default";
    const audience=AUDIENCES.has(body.audience)?body.audience:"all";
    const priority=PRIORITIES.has(body.priority)?body.priority:"default";
    const visibility=VISIBILITIES.has(body.visibility)?body.visibility:"private";
    if (!title || !message) return json(request,env,{error:"Titel und Nachricht sind erforderlich."},400);
    if (audience==="guests" && !body.allowEmptyGuestAudience) {
      const guestCount=await db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='guest'").first();
      if (!Number(guestCount?.count)) return json(request,env,{error:"Es gibt derzeit keine als Gast markierten Accounts im Auth-System."},409);
    }
    let recipients;
    if (audience==="single") {
      const accountId=Number(body.accountId);
      if (!Number.isSafeInteger(accountId) || accountId<0) return json(request,env,{error:"Wähle einen gültigen Account aus."},400);
      recipients=await db.prepare("SELECT id,role FROM users WHERE account_number=?").bind(accountId).all();
    } else if (audience==="guests") {
      recipients=await db.prepare("SELECT id,role FROM users WHERE role='guest'").all();
    } else if (audience==="registered") {
      recipients=await db.prepare("SELECT id,role FROM users WHERE role<>'guest' OR role IS NULL").all();
    } else {
      recipients=await db.prepare("SELECT id,role FROM users").all();
    }
    const targets=recipients.results||[];
    if (!targets.length) return json(request,env,{error:"Für diese Empfängergruppe wurden keine Accounts gefunden."},404);
    if (targets.length>1000) return json(request,env,{error:"Die Empfängergruppe ist zu groß. Bitte teile den Versand auf."},413);
    const scheduledAt=body.scheduledAt ? Date.parse(body.scheduledAt) : null;
    const expiresAt=body.expiresAt ? Date.parse(body.expiresAt) : null;
    if (scheduledAt!==null && (!Number.isFinite(scheduledAt) || scheduledAt<Date.now()-60000 || scheduledAt>Date.now()+366*86400000)) return json(request,env,{error:"Der geplante Zeitpunkt muss innerhalb der nächsten 366 Tage liegen."},400);
    if (expiresAt!==null && (!Number.isFinite(expiresAt) || expiresAt<=Date.now() || (scheduledAt!==null && expiresAt<=scheduledAt))) return json(request,env,{error:"Das Ablaufdatum muss nach dem Versandzeitpunkt liegen."},400);
    const cleanUrl=(value)=>{const v=safeText(value,2048);if(!v)return null;try{const u=new URL(v);return u.protocol==="https:"?u.toString():null;}catch{return null;}};
    const actions=Array.isArray(body.actions)?body.actions.slice(0,3).map(item=>({label:safeText(item?.label,30),action:safeText(item?.action,40)})).filter(item=>item.label&&item.action):[];
    const payload={
      type,channel,priority,visibility,
      sound:body.sound===false?false:(safeText(body.soundName,80)||"default"),
      soundUrl:cleanUrl(body.soundUrl), imageUrl:cleanUrl(body.imageUrl),
      vibration:body.vibration===false?false:true,
      vibrationPattern:Array.isArray(body.vibrationPattern)?body.vibrationPattern.slice(0,8).map(n=>Math.max(0,Math.min(2000,Number(n)||0))):[],
      led:body.led===false?false:true, ledColor:/^#[0-9a-f]{6}$/i.test(body.ledColor||"")?body.ledColor:"#8b7bff",
      groupKey:safeText(body.groupKey,80), progress:Math.max(0,Math.min(100,Number(body.progress)||0)),
      ongoing:Boolean(body.ongoing), autoCancel:body.autoCancel!==false, actions
    };
    const now=Date.now(), id=crypto.randomUUID(), statements=[];
    for (const target of targets) {
      statements.push(db.prepare("INSERT INTO notifications(id,created_by,recipient_user_id,title,message,payload_json,audience,scheduled_at,expires_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .bind(crypto.randomUUID(),user.id,target.id,title,message,JSON.stringify(payload),audience,scheduledAt,expiresAt,scheduledAt&&scheduledAt>now?"scheduled":"queued",now));
    }
    for(let i=0;i<statements.length;i+=80) await db.batch(statements.slice(i,i+80));
    return json(request,env,{ok:true,batchId:id,recipientCount:targets.length,status:scheduledAt&&scheduledAt>now?"scheduled":"queued",delivery:"queued_for_android_client"},201);
  }

  const cancelMatch=path.match(/^\/api\/notifications\/([A-Za-z0-9-]+)\/cancel$/);
  if (request.method==="POST" && cancelMatch) {
    const result=await db.prepare("UPDATE notifications SET status='cancelled' WHERE id=? AND created_by=? AND status IN ('queued','scheduled')").bind(cancelMatch[1],user.id).run();
    return json(request,env,{ok:true,changed:Number(result.meta?.changes||0)});
  }
  if (request.method==="DELETE" && path==="/api/notifications/outbox") {
    await db.prepare("DELETE FROM notifications WHERE created_by=?").bind(user.id).run();
    return json(request,env,{ok:true,cleared:true});
  }
  return json(request,env,{error:"Benachrichtigungs-Endpunkt nicht gefunden."},404);
}
