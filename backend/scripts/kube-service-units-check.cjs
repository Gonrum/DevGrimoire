#!/usr/bin/env node
/*
 * Pure-logic check für KubeClustersService (K1, Task 3).
 * Mongoose wird durch ein In-Memory-Surrogat ersetzt — wir prüfen
 * Verhalten (Cascade, Rollback, Scope-Filter), keine DB-Integration.
 */
const path = require('node:path');
const assert = require('node:assert/strict');

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}

const { KubeClustersService } = loadCompiled('kube/kube-clusters.service.js');
const { RequestContext } = loadCompiled('common/request-context.js');
const { UserRole } = loadCompiled('auth/schemas/user.schema.js');
const mongoose = loadCompiled('../node_modules/mongoose/index.js');
const { Types } = mongoose;

/** I3: läuft `fn` mit einem HTTP-artigen Actor im RequestContext. */
function asActor(role, fn) {
  return RequestContext.run({ userId: 'u-' + role, username: role, role }, undefined, fn);
}

let failures = 0, total = 0;
function check(label, fn) {
  total += 1;
  return Promise.resolve().then(fn).then(
    () => console.log(`✓ ${label}`),
    (err) => { failures += 1; console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`); },
  );
}

function makeModel() {
  const store = new Map();
  const model = {
    _store: store,
    async create(doc) {
      // Emuliert die echten Unique-Indizes aus dem KubeCluster-Schema
      // (customerId+slug / projectId+slug, siehe kube-cluster.schema.ts) —
      // sonst kann kein Check eine ECHTE Duplicate-Slug-Sequenz auslösen,
      // und genau die braucht der Regressionstest für den kritischen
      // Upsert-Kollisions-Bug unten.
      if (typeof doc.slug === 'string') {
        for (const existing of store.values()) {
          if (existing.slug !== doc.slug) continue;
          const sameProject = doc.projectId && existing.projectId
            && String(existing.projectId) === String(doc.projectId);
          const sameCustomer = doc.customerId && existing.customerId
            && String(existing.customerId) === String(doc.customerId);
          if (sameProject || sameCustomer) {
            const dupErr = new Error(
              `E11000 duplicate key error collection: kubeclusters dup key: { slug: "${doc.slug}" }`,
            );
            dupErr.code = 11000;
            throw dupErr;
          }
        }
      }
      const _id = doc._id || new Types.ObjectId();
      // `.save()` fehlte, und deshalb hatte update() — der einzige mutierende
      // Pfad — GAR KEINE Abdeckung: jeder Aufruf scheiterte am fehlenden
      // doc.save(). Dasselbe galt für recordConnectSuccess/-Error.
      const saved = Object.assign({ _id }, doc, {
        async save() { store.set(String(_id), saved); return saved; },
      });
      store.set(String(_id), saved);
      return saved;
    },
    findById(id) { return { exec: async () => store.get(String(id)) || null }; },
    find(filter) {
      return { sort: () => ({ exec: async () => [...store.values()].filter((d) => {
        if (filter.projectId) return String(d.projectId) === String(filter.projectId);
        if (filter.customerId) return String(d.customerId) === String(filter.customerId);
        return true;
      }) }) };
    },
    findOne(filter) { return { exec: async () => [...store.values()].find((d) =>
      d.slug === filter.slug &&
      (filter.projectId ? String(d.projectId) === String(filter.projectId) : true) &&
      (filter.customerId ? String(d.customerId) === String(filter.customerId) : true)) || null }; },
    updateOne(filter, update) { return { exec: async () => {
      const doc = store.get(String(filter._id));
      if (doc && update.$set) Object.assign(doc, update.$set);
      return { modifiedCount: doc ? 1 : 0 };
    } }; },
    deleteOne(filter) { return { exec: async () => { store.delete(String(filter._id)); return { deletedCount: 1 }; } }; },
    deleteMany(filter) { return { exec: async () => {
      const ids = filter._id?.$in || [];
      for (const id of ids) store.delete(String(id));
      return { deletedCount: ids.length };
    } }; },
  };
  return model;
}

/**
 * KubeTransportService-Attrappe. Zeichnet auf, für welche Cluster-Id der
 * Tunnel-Cache verworfen wurde — das ist die Zusicherung aus I2.
 */
function makeTransportStub() {
  const invalidated = [];
  return {
    _invalidated: invalidated,
    invalidate(clusterId) { invalidated.push(String(clusterId)); },
  };
}

function makeSecretsService() {
  // Modelliert das ECHTE Verhalten von SecretsService.create(): kein Insert,
  // sondern findOneAndUpdate({owner, environmentId, key}, ..., {upsert:true})
  // (backend/src/secrets/secrets.service.ts:66-76). Ein zweiter create()-
  // Aufruf mit demselben (Scope, environmentId, Key)-Tripel trifft denselben
  // Datensatz und überschreibt ihn — statt ein neues Secret anzulegen. Das
  // alte Surrogat mintete bei jedem Aufruf eine frische Id und konnte diesen
  // Bug (Task 3, Fix-Runde 1) deshalb nicht abbilden: 13/13 checks passed,
  // obwohl der Pfad kaputt war.
  const created = [];
  const byUpsertKey = new Map();
  function upsertKeyOf(dto) {
    const owner = dto.projectId ? `p:${dto.projectId}` : `c:${dto.customerId}`;
    const env = dto.environmentId ?? 'null';
    return `${owner}|${env}|${dto.key}`;
  }
  return {
    _created: created,
    async create(dto) {
      const k = upsertKeyOf(dto);
      const existing = byUpsertKey.get(k);
      if (existing) {
        // Upsert-Treffer: derselbe Datensatz wird überschrieben, NICHT neu
        // angelegt — `created` wächst hier bewusst nicht.
        existing.dto = dto;
        return { _id: String(existing._id) };
      }
      const _id = new Types.ObjectId();
      const entry = { _id, dto };
      byUpsertKey.set(k, entry);
      created.push(entry);
      return { _id: String(_id) };
    },
    async findById(id) {
      const hit = created.find((c) => String(c._id) === String(id));
      if (!hit) throw new Error('not found');
      return { value: hit.dto.value };
    },
  };
}

(async () => {
  const PROJECT = new Types.ObjectId();
  const GOOD_KUBECONFIG = [
    'apiVersion: v1', 'kind: Config', 'current-context: prod',
    'contexts:', '  - name: prod',
    '    context: { cluster: c, user: u }',
    'clusters:', '  - name: c',
    '    cluster: { server: "https://prod:6443", certificate-authority-data: Zm9v }',
    'users:', '  - name: u', '    user: { token: t }',
  ].join('\n');

  await check('create legt Cluster und Owned-Secret an', async () => {
    const clusterModel = makeModel();
    const secretModel = makeModel();
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(clusterModel, secretModel, secrets, makeTransportStub());
    const doc = await svc.create({
      label: 'Prod', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });
    assert.ok(doc.kubeconfigSecretId, 'kubeconfigSecretId fehlt');
    assert.equal(secrets._created.length, 1, 'kein Secret angelegt');
    assert.equal(secrets._created[0].dto.value, GOOD_KUBECONFIG);
  });

  await check('create rollt das Secret zurück, wenn der Slug im Scope bereits existiert (409, nicht 500)', async () => {
    const clusterModel = makeModel();
    const secretModel = makeModel();
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(clusterModel, secretModel, secrets, makeTransportStub());

    // Simuliert Mongos Unique-Index-Verletzung (E11000), wie sie beim
    // zweiten Cluster mit demselben Slug im selben Scope auftreten würde.
    const dupErr = new Error(
      'E11000 duplicate key error collection: devgrimoire.kubeclusters index: ' +
      'projectId_1_slug_1 dup key: { projectId: ObjectId(...), slug: "prod" }',
    );
    dupErr.code = 11000;
    clusterModel.create = async () => { throw dupErr; };

    let deletedFilter = null;
    secretModel.deleteMany = (f) => { deletedFilter = f; return { exec: async () => ({ deletedCount: 1 }) }; };

    const err = await svc.create({
      label: 'Prod', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    }).then(() => null, (e) => e);

    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 409, 'Duplicate-Slug muss Conflict sein, nicht 500');
    assert.equal(secrets._created.length, 1, 'Secret muss vor dem Duplicate-Error angelegt worden sein');
    assert.ok(deletedFilter, 'Rollback (secretModel.deleteMany) wurde nicht gerufen');
    assert.equal(
      String(deletedFilter._id.$in[0]),
      String(secrets._created[0]._id),
      'Rollback muss genau das eben angelegte Secret löschen',
    );
  });

  await check('create übernimmt clusterServer aus der Kubeconfig', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const doc = await svc.create({
      label: 'Prod', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });
    assert.equal(doc.clusterServer, 'https://prod:6443');
  });

  await check('create lehnt unbekannten Context ab', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'gibtsnicht', transport: 'direct',
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.match(String(err.message), /context/i);
  });

  await check('create lehnt Exec-Plugin-Kubeconfig ab', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const EXEC = GOOD_KUBECONFIG.replace('user: { token: t }', 'user: { exec: { apiVersion: v1, command: aws } }');
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT),
      kubeconfig: EXEC, contextName: 'prod', transport: 'direct',
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.match(String(err.message), /exec/i);
  });

  await check('delete räumt das Owned-Secret mit ab', async () => {
    const clusterModel = makeModel();
    const secretModel = makeModel();
    const svc = new KubeClustersService(clusterModel, secretModel, makeSecretsService(), makeTransportStub());
    const doc = await svc.create({
      label: 'Prod', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });
    let deletedFilter = null;
    secretModel.deleteMany = (f) => { deletedFilter = f; return { exec: async () => ({ deletedCount: 1 }) }; };
    await svc.delete(String(doc._id));
    assert.ok(deletedFilter, 'deleteMany wurde nicht gerufen');
    assert.equal(String(deletedFilter.ownedByKubeClusterId), String(doc._id));
    assert.equal(clusterModel._store.has(String(doc._id)), false, 'Cluster nicht gelöscht');
  });

  await check('findByProjectId filtert nach Scope', async () => {
    const clusterModel = makeModel();
    const svc = new KubeClustersService(clusterModel, makeModel(), makeSecretsService(), makeTransportStub());
    await svc.create({ label: 'A', slug: 'a', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct' });
    await svc.create({ label: 'B', slug: 'b', projectId: String(new Types.ObjectId()), kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct' });
    const found = await svc.findByProjectId(String(PROJECT));
    assert.equal(found.length, 1);
    assert.equal(found[0].slug, 'a');
  });

  // ---------------------------------------------------------------------
  // T-477: Scope-Prüfung in findById()/findBySlug()/visibleToActor()
  //
  // `asActor()` oben setzt bewusst KEINE Scope-Felder — das ist der
  // HTTP-Default (`projectScopeMode ?? 'all'`) und würde jeden Check trivial
  // bestehen lassen. Diese Fälle bauen einen echt verengten Actor.
  // ---------------------------------------------------------------------

  /** Actor mit explizit verengtem Projekt-Scope (die API-Key-Konfiguration, um die es bei T-477 geht). */
  function asScopedActor(allowedProjectIds, fn) {
    return RequestContext.run({
      userId: 'u-scoped', username: 'scoped', role: 'user',
      projectScopeMode: 'allowlist', allowedProjectIds,
      customerScopeMode: 'allowlist', allowedCustomerIds: [],
    }, undefined, fn);
  }

  /**
   * Legt zwei Cluster an: einen im eigenen Projekt, einen in einem fremden.
   * Gibt { svc, clusterModel, secretModel, own, foreign, foreignProject } zurück.
   */
  async function twoClusterFixture() {
    const clusterModel = makeModel();
    const secretModel = makeModel();
    const svc = new KubeClustersService(clusterModel, secretModel, makeSecretsService(), makeTransportStub());
    const foreignProject = String(new Types.ObjectId());
    // create() läuft ohne Actor (interner Pfad), damit beide Cluster entstehen.
    const own = await svc.create({
      label: 'Own', slug: 'own', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });
    const foreign = await svc.create({
      label: 'Foreign', slug: 'foreign', projectId: foreignProject,
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });
    return { svc, clusterModel, secretModel, own, foreign, foreignProject };
  }

  await check('T-477: findById verweigert einen fremden Cluster (403)', async () => {
    const fx = await twoClusterFixture();
    await asScopedActor([String(PROJECT)], async () => {
      const err = await fx.svc.findById(String(fx.foreign._id)).then(() => null, (e) => e);
      assert.ok(err, 'ein verengter Actor hätte den fremden Cluster nicht lesen dürfen');
      assert.equal(typeof err.getStatus, 'function', 'erwartet eine HttpException');
      assert.equal(err.getStatus(), 403, `erwartet 403, bekam ${err.getStatus()}`);
      // Die Meldung nennt laut JSDoc von assertClusterAccess bewusst das Label,
      // aber nie die Projekt- oder Kunden-Id: wer den Cluster nicht sehen
      // darf, soll aus der Absage nicht erfahren, wem er gehört.
      assert.ok(!String(err.message).includes(fx.foreignProject),
        'die Absage leakt die fremde Projekt-Id');
      assert.match(String(err.message), /Foreign/,
        'das Label fehlt — die Meldung soll den Cluster benennen, den der Aufrufer meint');
      // Der eigene Cluster bleibt erreichbar — sonst wäre die Prüfung kein
      // Scope, sondern eine Abschaltung.
      const own = await fx.svc.findById(String(fx.own._id));
      assert.equal(own.slug, 'own');
    });
  });

  await check('K3-I1: findByIdUnscoped lädt einen fremden Cluster ohne 403, findById verweigert ihn weiter', async () => {
    const fx = await twoClusterFixture();
    await asScopedActor([String(PROJECT)], async () => {
      // Nur für KubeWritesService: der muss die Scope-Ablehnung selbst
      // treffen, damit sie eine Audit-Zeile bekommt.
      const doc = await fx.svc.findByIdUnscoped(String(fx.foreign._id));
      assert.equal(doc.slug, 'foreign');
      const err = await fx.svc.findById(String(fx.foreign._id)).then(() => null, (e) => e);
      assert.ok(err && err.getStatus() === 403, 'findById muss weiterhin scope-prüfen');
      const missing = await fx.svc.findByIdUnscoped(String(new Types.ObjectId())).then(() => null, (e) => e);
      assert.ok(missing && missing.getStatus() === 404, 'unbekannte Id: 404');
    });
  });

  await check('T-477: findBySlug verweigert einen fremden Cluster', async () => {
    const fx = await twoClusterFixture();
    await asScopedActor([String(PROJECT)], async () => {
      const err = await fx.svc
        .findBySlug('foreign', { projectId: fx.foreignProject })
        .then(() => null, (e) => e);
      assert.ok(err, 'findBySlug hätte den fremden Cluster nicht liefern dürfen');
      assert.equal(err.getStatus(), 403);
      const own = await fx.svc.findBySlug('own', { projectId: String(PROJECT) });
      assert.equal(own.slug, 'own');
    });
  });

  await check('T-477: delete verweigert einen fremden Cluster UND rührt dessen Secret nicht an', async () => {
    const fx = await twoClusterFixture();
    let deleteManyCalled = false;
    fx.secretModel.deleteMany = (_filter) => {
      deleteManyCalled = true;
      return { exec: async () => ({ deletedCount: 1 }) };
    };
    await asScopedActor([String(PROJECT)], async () => {
      const err = await fx.svc.delete(String(fx.foreign._id)).then(() => null, (e) => e);
      assert.ok(err, 'delete hätte den fremden Cluster nicht löschen dürfen');
      assert.equal(err.getStatus(), 403);
    });
    assert.equal(deleteManyCalled, false,
      'die Secret-Kaskade lief trotz Ablehnung — delete() prüft den Scope zu spät');
    assert.equal(fx.clusterModel._store.has(String(fx.foreign._id)), true,
      'der fremde Cluster wurde gelöscht');
    // Der eigene Cluster muss weiterhin löschbar bleiben, inklusive Kaskade.
    await asScopedActor([String(PROJECT)], () => fx.svc.delete(String(fx.own._id)));
    assert.equal(fx.clusterModel._store.has(String(fx.own._id)), false,
      'der eigene Cluster wurde nicht gelöscht');
    assert.equal(deleteManyCalled, true, 'die Secret-Kaskade lief für den eigenen Cluster nicht');
  });

  await check('T-477: findByProjectId filtert fremde Cluster für einen verengten Actor', async () => {
    const fx = await twoClusterFixture();
    await asScopedActor([String(PROJECT)], async () => {
      const ownList = await fx.svc.findByProjectId(String(PROJECT));
      assert.equal(ownList.length, 1, 'der eigene Cluster fehlt in der Liste');
      // Der Enumerations-Vektor aus dem Review: die Route beantwortet
      // „welche Cluster hat Projekt X" für JEDES X, weil projectId aus dem
      // Query-String kommt. visibleToActor() muss das abschneiden.
      const foreignList = await fx.svc.findByProjectId(fx.foreignProject);
      assert.equal(foreignList.length, 0,
        'fremde Cluster wurden aufgelistet — die Query-String-Enumeration ist offen');
    });
  });

  await check('T-477: create in fremdes Projekt/fremden Kunden wird abgelehnt, nichts angelegt', async () => {
    const clusterModel = makeModel();
    const secretModel = makeModel();
    let secretCreates = 0;
    const secrets = makeSecretsService();
    const origCreate = secrets.create.bind(secrets);
    secrets.create = async (dto) => { secretCreates += 1; return origCreate(dto); };
    const svc = new KubeClustersService(clusterModel, secretModel, secrets, makeTransportStub());
    const foreignProject = String(new Types.ObjectId());
    const foreignCustomer = String(new Types.ObjectId());
    await asScopedActor([String(PROJECT)], async () => {
      for (const owner of [{ projectId: foreignProject }, { customerId: foreignCustomer }]) {
        const err = await svc.create({
          label: 'X', slug: 'x', ...owner,
          kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
        }).then(() => null, (e) => e);
        assert.ok(err, `create in ${JSON.stringify(owner)} hätte abgelehnt werden müssen`);
        assert.equal(err.getStatus(), 403);
      }
      assert.equal(clusterModel._store.size, 0, 'ein Cluster wurde trotz Ablehnung angelegt');
      assert.equal(secretCreates, 0, 'das Kubeconfig-Secret wurde vor der Scope-Prüfung angelegt');
      // Im eigenen Projekt geht es weiter.
      const own = await svc.create({
        label: 'Own', slug: 'own', projectId: String(PROJECT),
        kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
      });
      assert.equal(own.slug, 'own');
    });
  });

  await check('T-477: kein Actor (interner Aufrufer / stdio-MCP) bleibt ungegated', async () => {
    const fx = await twoClusterFixture();
    // Dokumentierte Konvention dieses Moduls (siehe assertFlagPermission und
    // SecretsService): JwtAuthGuard hängt global, jeder echte HTTP-Aufruf hat
    // einen Actor; ein fehlender Actor ist ein vertrauenswürdiger interner
    // Aufrufer. Ein fail-closed-Check würde hier den stdio-MCP-Transport
    // ausschalten, der kein RequestContext.run() aufsetzt.
    assert.equal(RequestContext.getUser(), undefined, 'Testannahme: kein Actor gesetzt');
    const doc = await fx.svc.findById(String(fx.foreign._id));
    assert.equal(doc.slug, 'foreign');
    const list = await fx.svc.findByProjectId(fx.foreignProject);
    assert.equal(list.length, 1);
  });

  await check('T-477: Admin-Rolle umgeht den Daten-Scope NICHT', async () => {
    const fx = await twoClusterFixture();
    // permissions.ts dokumentiert das ausdrücklich: der Rollen-Bypass gilt nur
    // für actorHasPermission (Berechtigungen), nicht für den Daten-Scope. Ein
    // Admin mit bewusst verengtem API-Key will genau diese Verengung.
    await RequestContext.run({
      userId: 'u-admin', username: 'admin', role: UserRole.ADMIN,
      projectScopeMode: 'allowlist', allowedProjectIds: [String(PROJECT)],
      customerScopeMode: 'allowlist', allowedCustomerIds: [],
    }, undefined, async () => {
      const err = await fx.svc.findById(String(fx.foreign._id)).then(() => null, (e) => e);
      assert.ok(err, 'ein verengter Admin hätte den fremden Cluster nicht lesen dürfen');
      assert.equal(err.getStatus(), 403);
    });
    // Ohne Verengung (Default 'all') bleibt der Admin uneingeschränkt.
    await RequestContext.run({
      userId: 'u-admin2', username: 'admin2', role: UserRole.ADMIN,
    }, undefined, async () => {
      const doc = await fx.svc.findById(String(fx.foreign._id));
      assert.equal(doc.slug, 'foreign');
    });
  });

  await check('allowMcpWrites bei readOnly wird als BadRequest abgelehnt', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct', allowMcpWrites: true,
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400, 'muss BadRequest sein, nicht ValidationError/500');
  });

  await check('ssh-tunnel ohne sshConnectionId wird als BadRequest abgelehnt', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'ssh-tunnel',
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400);
  });

  await check('create ohne projectId und customerId wird als BadRequest abgelehnt', async () => {
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(makeModel(), makeModel(), secrets, makeTransportStub());
    const err = await svc.create({
      label: 'X', slug: 'x', kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct',
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400, 'muss BadRequest sein, nicht ValidationError/500');
    assert.equal(secrets._created.length, 0, 'darf kein Secret anlegen, bevor der Scope geprüft ist');
  });

  await check('create mit projectId UND customerId wird als BadRequest abgelehnt', async () => {
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(makeModel(), makeModel(), secrets, makeTransportStub());
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), customerId: String(new Types.ObjectId()),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400, 'muss BadRequest sein, nicht ValidationError/500');
    assert.equal(secrets._created.length, 0, 'darf kein Secret anlegen, bevor der Scope geprüft ist');
  });

  // ------------------------------------------------------------------
  // create(): Admin-Gate für readOnly/allowMcpWrites (I3)
  // ------------------------------------------------------------------
  // Der eigentliche Hebel ist nicht die Route (POST war komplett offen,
  // CreateKubeClusterDto nimmt readOnly/allowMcpWrites klaglos an), sondern
  // die beiden Flags selbst — für JEDEN Aufrufer, admin oder nicht.

  await check('create lehnt readOnly=false von einem Nicht-Admin als 403 ab und nennt das Feld (I3)', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await asActor(UserRole.USER, () => svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct', readOnly: false,
    })).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 403, 'muss Forbidden sein, nicht BadRequest');
    assert.match(String(err.message), /readOnly/, 'Meldung muss das Feld benennen');
  });

  await check('create lehnt allowMcpWrites=true von einem Nicht-Admin als 403 ab und nennt das Feld (I3)', async () => {
    // readOnly bewusst NICHT mitgesetzt: sonst würde assertFlagPermission
    // schon am ersten (readOnly-)Zweig scheitern und der Test könnte den
    // allowMcpWrites-Zweig gar nicht erreichen.
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await asActor(UserRole.USER, () => svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct', allowMcpWrites: true,
    })).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 403, 'muss Forbidden sein');
    assert.match(String(err.message), /allowMcpWrites/, 'Meldung muss das Feld benennen');
  });

  await check('create erlaubt einem Admin readOnly=false und allowMcpWrites=true (I3)', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const doc = await asActor(UserRole.ADMIN, () => svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct', readOnly: false, allowMcpWrites: true,
    }));
    assert.equal(doc.readOnly, false);
    assert.equal(doc.allowMcpWrites, true);
  });

  await check('create erlaubt einem Nicht-Admin einen Cluster OHNE Rechte-Flags anzulegen (I3)', async () => {
    // Die Spec verlangt Admin-only für die Flags, nicht für Cluster-CRUD an
    // sich — SSH-Connections gaten ihr CRUD schliesslich auch nicht.
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const doc = await asActor(UserRole.USER, () => svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct',
    }));
    assert.equal(doc.readOnly, true, 'Default bleibt readOnly=true');
    assert.equal(doc.allowMcpWrites, false);
  });

  await check('prometheus.enabled ohne namespace/service/port wird als BadRequest abgelehnt', async () => {
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(makeModel(), makeModel(), secrets, makeTransportStub());
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: GOOD_KUBECONFIG,
      contextName: 'prod', transport: 'direct',
      prometheus: { enabled: true },
    }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400, 'muss BadRequest sein, nicht ValidationError/500');
    assert.equal(secrets._created.length, 0, 'darf kein Secret anlegen, bevor die Invariante geprüft ist');
  });

  await check('create überschreibt nicht das Secret des ersten Clusters, wenn ein zweiter mit demselben Slug im selben Scope fehlschlägt', async () => {
    // Regression für den kritischen Bug aus Fix-Runde 1: SecretsService.create()
    // ist kein Insert, sondern ein Upsert über (Scope, environmentId, Key)
    // (backend/src/secrets/secrets.service.ts:66-76). Ein slug-basierter Key
    // hätte beim zweiten, zum Scheitern verurteilten create()-Aufruf denselben
    // Key wie der erste getroffen — der Upsert hätte das Secret des ERSTEN,
    // erfolgreichen Clusters mit dem Inhalt des zweiten überschrieben, und der
    // anschließende Rollback hätte es dann gelöscht. Zwei ECHTE create()-Aufrufe
    // hier, kein gemockter clusterModel.create — nur so kann die reale
    // Slug-Kollision (siehe makeModel()) überhaupt auftreten.
    const clusterModel = makeModel();
    const secretModel = makeModel();
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(clusterModel, secretModel, secrets, makeTransportStub());

    const SECOND_KUBECONFIG = GOOD_KUBECONFIG.replace('token: t', 'token: t-second');

    const first = await svc.create({
      label: 'Erster', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });

    const err = await svc.create({
      label: 'Zweiter', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: SECOND_KUBECONFIG, contextName: 'prod', transport: 'direct',
    }).then(() => null, (e) => e);

    assert.ok(err, 'zweiter create() mit demselben Slug im selben Scope hätte scheitern müssen');
    assert.equal(err.status, 409, 'Duplicate-Slug muss 409 sein');

    const firstSecretAfterwards = await secrets.findById(String(first.kubeconfigSecretId));
    assert.equal(
      firstSecretAfterwards.value,
      GOOD_KUBECONFIG,
      'das Secret des ERSTEN, erfolgreichen Clusters wurde vom fehlgeschlagenen zweiten Aufruf überschrieben',
    );
    assert.equal(
      secrets._created.length,
      2,
      'zwei create()-Aufrufe müssen zwei eigenständige Secrets anlegen (verschiedene Keys), nicht per Upsert denselben Datensatz treffen',
    );

    const stillThere = await svc.findById(String(first._id));
    assert.equal(
      String(stillThere.kubeconfigSecretId),
      String(first.kubeconfigSecretId),
      'der erste Cluster muss weiterhin auf sein eigenes, unverändertes Secret zeigen',
    );
  });

  // ------------------------------------------------------------------
  // create(): Server-URL-Invarianten (I5 / I8)
  // ------------------------------------------------------------------

  await check('create lehnt einen nicht-https Cluster-Server als 400 ab', async () => {
    // Der Parser winkt `http://prod:8080` mit einer blossen `no_ca`-Warnung
    // durch — der Cluster war anlegbar und funktionierte danach, mit
    // `Authorization: Bearer <token>` im Klartext auf der Leitung.
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(makeModel(), makeModel(), secrets, makeTransportStub());
    const PLAIN = GOOD_KUBECONFIG.replace('https://prod:6443', 'http://prod:8080');
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: PLAIN,
      contextName: 'prod', transport: 'direct', allowInsecureTls: true,
    }).then(() => null, (e) => e);
    assert.ok(err, 'http-Cluster-Server wurde akzeptiert');
    assert.equal(err.status, 400);
    assert.match(String(err.message), /https/i);
    assert.equal(secrets._created.length, 0, 'darf kein Secret anlegen, bevor die Server-URL geprüft ist');
  });

  await check('create lehnt einen Context ohne Cluster-Eintrag als 400 ab (nicht 500)', async () => {
    // Ein Context, der auf einen in der Datei fehlenden Cluster zeigt,
    // parst anstandslos und liefert `server: ''`. create() kopierte das in
    // das `required: true`-Feld clusterServer → Mongoose-ValidationError →
    // HTTP 500 aus Caller-Input.
    const secrets = makeSecretsService();
    const svc = new KubeClustersService(makeModel(), makeModel(), secrets, makeTransportStub());
    const DANGLING = [
      'apiVersion: v1', 'kind: Config', 'current-context: prod',
      'contexts:', '  - name: prod',
      '    context: { cluster: gibtsnicht, user: u }',
      'clusters: []',
      'users:', '  - name: u', '    user: { token: t }',
    ].join('\n');
    const err = await svc.create({
      label: 'X', slug: 'x', projectId: String(PROJECT), kubeconfig: DANGLING,
      contextName: 'prod', transport: 'direct', allowInsecureTls: true,
    }).then(() => null, (e) => e);
    assert.ok(err, 'Context ohne Cluster-Eintrag wurde akzeptiert');
    assert.equal(err.status, 400, 'muss BadRequest sein, nicht ValidationError/500');
    assert.equal(secrets._created.length, 0, 'darf kein Secret anlegen, bevor die Server-URL geprüft ist');
  });

  // ------------------------------------------------------------------
  // update() / recordConnect* — bis hierhin ohne jede Abdeckung (A2)
  // ------------------------------------------------------------------

  const SSH_A = new Types.ObjectId();
  const SSH_B = new Types.ObjectId();

  async function makeTunnelCluster(overrides = {}) {
    const clusterModel = makeModel();
    const transport = makeTransportStub();
    const svc = new KubeClustersService(clusterModel, makeModel(), makeSecretsService(), transport);
    const doc = await svc.create({
      label: 'Prod', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod',
      transport: 'ssh-tunnel', sshConnectionId: String(SSH_A),
      ...overrides,
    });
    return { svc, doc, transport, clusterModel };
  }

  await check('update lehnt das Umschalten von allowInsecureTls ab, auch als Admin (T-478)', async () => {
    const { svc, doc } = await makeTunnelCluster();
    for (const role of [UserRole.USER, UserRole.ADMIN]) {
      const err = await asActor(role, () => svc.update(String(doc._id), { allowInsecureTls: true }))
        .then(() => null, (e) => e);
      assert.ok(err, `${role}: Umschalten wurde akzeptiert`);
      assert.equal(err.status, 400);
      assert.match(String(err.message), /allowInsecureTls/);
    }
    // The stored value itself may be sent back (forms that echo the record).
    const out = await asActor(UserRole.USER, () => svc.update(String(doc._id), { allowInsecureTls: false, label: 'X2' }));
    assert.equal(out.allowInsecureTls, false);
    assert.equal(out.label, 'X2');
  });

  await check('update ändert Metadaten und schreibt sie zurück', async () => {
    const { svc, doc, clusterModel } = await makeTunnelCluster();
    const out = await svc.update(String(doc._id), {
      label: 'Produktion', defaultNamespace: 'apps', description: 'neu', tags: ['a', 'b'],
    });
    assert.equal(out.label, 'Produktion');
    assert.equal(out.defaultNamespace, 'apps');
    assert.equal(out.description, 'neu');
    assert.deepEqual(out.tags, ['a', 'b']);
    assert.equal(clusterModel._store.get(String(doc._id)).label, 'Produktion', 'doc.save() wurde nicht gerufen');
  });

  // ------------------------------------------------------------------
  // update(): Admin-Gate für readOnly/allowMcpWrites (I3)
  // ------------------------------------------------------------------

  await check('update lehnt readOnly=false von einem Nicht-Admin als 403 ab und nennt das Feld (I3)', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const err = await asActor(UserRole.USER, () => svc.update(String(doc._id), { readOnly: false }))
      .then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 403, 'muss Forbidden sein');
    assert.match(String(err.message), /readOnly/, 'Meldung muss das Feld benennen');
  });

  await check('update lehnt allowMcpWrites=true von einem Nicht-Admin als 403 ab und nennt das Feld (I3)', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const err = await asActor(UserRole.USER, () => svc.update(String(doc._id), { allowMcpWrites: true }))
      .then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 403, 'muss Forbidden sein');
    assert.match(String(err.message), /allowMcpWrites/, 'Meldung muss das Feld benennen');
  });

  await check('update erlaubt einem Admin readOnly=false zu setzen (I3)', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const out = await asActor(UserRole.ADMIN, () => svc.update(String(doc._id), { readOnly: false }));
    assert.equal(out.readOnly, false);
  });

  await check('update erlaubt einem Nicht-Admin harmlose Felder wie label zu ändern (I3)', async () => {
    // Vorher: @Roles(ADMIN) auf der ganzen PATCH-Route verbot einem
    // Nicht-Admin sogar das blosse Umbenennen — das hat die Spec nie
    // verlangt ("Cluster-CRUD wie SSH-Connections", und SSH gated sein
    // CRUD gar nicht).
    const { svc, doc } = await makeTunnelCluster();
    const out = await asActor(UserRole.USER, () => svc.update(String(doc._id), { label: 'Umbenannt' }));
    assert.equal(out.label, 'Umbenannt');
  });

  await check('update ohne RequestContext-Actor (interner Aufrufer) bleibt ungegated (I3)', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const out = await svc.update(String(doc._id), { readOnly: false });
    assert.equal(out.readOnly, false);
  });

  await check('update lehnt allowMcpWrites bei readOnly als 400 ab', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const err = await svc.update(String(doc._id), { allowMcpWrites: true }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400, 'muss BadRequest sein, nicht ValidationError/500');
  });

  await check('update lehnt ssh-tunnel ohne sshConnectionId als 400 ab', async () => {
    const clusterModel = makeModel();
    const svc = new KubeClustersService(clusterModel, makeModel(), makeSecretsService(), makeTransportStub());
    const doc = await svc.create({
      label: 'Prod', slug: 'prod', projectId: String(PROJECT),
      kubeconfig: GOOD_KUBECONFIG, contextName: 'prod', transport: 'direct',
    });
    const err = await svc.update(String(doc._id), { transport: 'ssh-tunnel' }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400);
  });

  await check('update lehnt prometheus.enabled ohne namespace/service/port als 400 ab', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const err = await svc.update(String(doc._id), { prometheus: { enabled: true } }).then(() => null, (e) => e);
    assert.ok(err, 'hätte fehlschlagen müssen');
    assert.equal(err.status, 400);
  });

  await check('update füllt prometheus.path auf den Schema-Default auf', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const out = await svc.update(String(doc._id), {
      prometheus: { enabled: true, namespace: 'monitoring', service: 'prom', port: 9090 },
    });
    assert.equal(out.prometheus.path, '/');
  });

  await check('update verwirft den Tunnel-Cache, wenn transport wechselt', async () => {
    // I2: sonst tunnelt der Cluster bis zu eine Idle-TTL lang weiter über
    // den ALTEN Bastion-Host — mit K2s Polling potenziell unbegrenzt.
    const { svc, doc, transport } = await makeTunnelCluster();
    await svc.update(String(doc._id), { transport: 'direct' });
    assert.deepEqual(transport._invalidated, [String(doc._id)], 'Tunnel-Cache wurde nicht verworfen');
  });

  await check('update verwirft den Tunnel-Cache, wenn sshConnectionId wechselt', async () => {
    const { svc, doc, transport } = await makeTunnelCluster();
    await svc.update(String(doc._id), { sshConnectionId: String(SSH_B) });
    assert.deepEqual(transport._invalidated, [String(doc._id)], 'Bastion gewechselt, Tunnel-Cache blieb stehen');
  });

  await check('update lässt den Tunnel-Cache bei einer reinen Label-Änderung in Ruhe', async () => {
    // Invalidieren schliesst den Tunnel sofort, auch unter laufenden
    // Requests. Für eine Umbenennung wäre das grundlose Störung.
    const { svc, doc, transport } = await makeTunnelCluster();
    await svc.update(String(doc._id), { label: 'Nur umbenannt' });
    assert.deepEqual(transport._invalidated, [], 'reine Umbenennung hat den Tunnel abgerissen');
  });

  await check('delete verwirft den Tunnel-Cache', async () => {
    // I2: sonst überleben Listener und ssh2-Client die gelöschte Entität.
    const { svc, doc, transport } = await makeTunnelCluster();
    await svc.delete(String(doc._id));
    assert.deepEqual(transport._invalidated, [String(doc._id)], 'Tunnel überlebt den gelöschten Cluster');
  });

  await check('recordConnectSuccess setzt lastConnectedAt und löscht lastConnectError', async () => {
    const { svc, doc } = await makeTunnelCluster();
    await svc.recordConnectError(String(doc._id), 'kaputt');
    const after = await svc.recordConnectSuccess(String(doc._id));
    assert.ok(after.lastConnectedAt instanceof Date, 'lastConnectedAt nicht gesetzt');
    assert.equal(after.lastConnectError, undefined, 'alter Fehler blieb stehen');
  });

  await check('recordConnectError kürzt die Meldung auf 500 Zeichen', async () => {
    const { svc, doc } = await makeTunnelCluster();
    const after = await svc.recordConnectError(String(doc._id), 'x'.repeat(5000));
    assert.equal(after.lastConnectError.message.length, 500);
    assert.ok(after.lastConnectError.at instanceof Date);
  });

  await check('findById wirft NotFound bei unbekannter Id', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await svc.findById(String(new Types.ObjectId())).then(() => null, (e) => e);
    assert.ok(err, 'hätte werfen müssen');
  });

  await check('findById wirft bei ungültiger Id statt zu filtern', async () => {
    const svc = new KubeClustersService(makeModel(), makeModel(), makeSecretsService(), makeTransportStub());
    const err = await svc.findById('keine-objectid').then(() => null, (e) => e);
    assert.ok(err, 'ungültige Id muss abgelehnt werden, nicht in den Filter wandern');
  });

  console.log('');
  console.log(`Kube service unit checks: ${total - failures}/${total} passed`);
  if (failures > 0) process.exit(1);
})();
