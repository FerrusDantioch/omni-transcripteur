// ==========================================================
// Regroupement des « empreintes vocales » par ressemblance.
//
// Chaque passage de parole a une empreinte : une liste de 256 nombres.
// Deux passages de la même personne ont des empreintes orientées dans
// la même direction sur la sphère unité (« distance cosinus »).
//
// Améliorations clés :
//   - centres toujours re-normalisés sur la sphère unité (évite qu'un grand
//     groupe voie sa norme rétrécir et absorbe d'autres voix) ;
//   - pondération par la durée et la confiance de chaque passage ;
//   - pénalité quand deux groupes cohabitent dans les mêmes fenêtres ;
//   - attribution exclusive 1-à-1 à l'intérieur de chaque fenêtre de 10 s
//     (deux voix entendues ensemble ne peuvent plus recevoir le même numéro) ;
//   - prise en charge optionnelle de « profils vocaux » enregistrés.
// ==========================================================

// Seuil de distance cosinus calibré pour WeSpeaker ResNet34-LM
// (distance = 1 - similarité cosinus ; 0 = identique, 1 = orthogonal).
const SEUIL_AUTOMATIQUE = 0.52;
// Distance maximale pour reconnaître un profil vocal enregistré à l'avance
const SEUIL_PROFIL_INCONNU = 0.48;
export const VOIX_MAX = 8;
// Au-delà de ce nombre de passages, on réalise un échantillonnage stratifié
const TAILLE_MAX_DIRECTE = 350;
const DUREE_FIABLE_MIN = 1.0;

/**
 * Regroupe des empreintes vocales sans profil préalable.
 * @param {Array<{empreinte: Float32Array|null, duree: number, confiance?: number, fenetre?: number}>} elements
 * @param {number|null} nombreVoix nombre de voix voulu (2 à 8), ou null = automatique
 * @returns {number[]} numéro de groupe (0, 1, 2…) pour chaque élément, dans l'ordre d'apparition
 */
export function regrouperEmpreintes(elements, nombreVoix = null) {
  return regrouperAvecProfils(elements, { nombreVoix, profils: [] }).etiquettes;
}

/**
 * Regroupe des empreintes en s'appuyant éventuellement sur des profils vocaux enregistrés.
 * @param {Array<{empreinte: Float32Array|null, duree: number, confiance?: number, fenetre?: number}>} elements
 * @param {object} [options]
 * @param {number|null} [options.nombreVoix] nombre total de voix attendu (2 à 8), ou null = automatique
 * @param {Array<{nom: string, empreinte: Float32Array|number[]}>} [options.profils]
 * @returns {{etiquettes: number[], noms: string[]|null}}
 */
export function regrouperAvecProfils(elements, { nombreVoix = null, profils = [] } = {}) {
  if (elements.length === 0) return { etiquettes: [], noms: null };

  const fiables = [];
  elements.forEach((e, i) => {
    if (e.empreinte && e.duree >= DUREE_FIABLE_MIN) fiables.push(i);
  });

  // Aucun passage fiable : si des empreintes courtes existent sans profil, tout en 0
  const avecEmpreinte = [];
  elements.forEach((e, i) => {
    if (e.empreinte) avecEmpreinte.push(i);
  });
  if (fiables.length === 0 && (!profils || profils.length === 0)) {
    return { etiquettes: elements.map(() => 0), noms: null };
  }

  // --- Cas 1 : Des profils vocaux de référence sont fournis ---
  if (profils && profils.length > 0) {
    return regrouperAvecProfilsConnus(elements, fiables, avecEmpreinte, nombreVoix, profils);
  }

  // --- Cas 2 : Regroupement purement non supervisé ---
  const centres = formerCentres(elements, fiables, nombreVoix);
  const { etiquettes } = affinerAttribution(elements, fiables, centres);
  return { etiquettes: renumeroterParApparition(etiquettes), noms: null };
}

function regrouperAvecProfilsConnus(elements, fiables, avecEmpreinte, nombreVoix, profils) {
  const centresProfils = profils.map((p) => normaliser(p.empreinte));
  const indicesCandidats = fiables.length > 0 ? fiables : avecEmpreinte;

  // 1) Pré-affectation exclusive des éléments sur les profils connus
  const assignInit = assignerParFenetre(elements, centresProfils);
  const reconnusProfil = new Set();
  const restants = [];

  for (const i of indicesCandidats) {
    const pIdx = assignInit[i];
    const d = pIdx >= 0 ? distanceCosinus(normaliser(elements[i].empreinte), centresProfils[pIdx]) : Infinity;
    if (d <= SEUIL_PROFIL_INCONNU) {
      reconnusProfil.add(pIdx);
    } else if (elements[i].duree >= DUREE_FIABLE_MIN) {
      restants.push(i);
    }
  }

  // Aucun profil enregistré ne correspond à cet enregistrement :
  // on bascule proprement sur le regroupement non supervisé classique.
  if (reconnusProfil.size === 0) {
    if (fiables.length === 0) return { etiquettes: elements.map(() => 0), noms: null };
    const centres = formerCentres(elements, fiables, nombreVoix);
    const { etiquettes } = affinerAttribution(elements, fiables, centres);
    return { etiquettes: renumeroterParApparition(etiquettes), noms: null };
  }

  // On ne garde que les profils effectivement reconnus dans cet audio
  // (évite qu'un joueur absent apparaisse par erreur sur un bruit ou un bout court).
  const profilsPresents = [];
  const centresProfilsPresents = [];
  profils.forEach((p, idx) => {
    if (reconnusProfil.has(idx)) {
      profilsPresents.push(p);
      centresProfilsPresents.push(centresProfils[idx]);
    }
  });

  // 2) Regroupement des voix inconnues restantes (joueurs sans profil enregistré)
  const plafondTotal = nombreVoix ? Math.min(nombreVoix, VOIX_MAX) : VOIX_MAX;
  const maxInconnus = Math.max(0, plafondTotal - profilsPresents.length);
  let centresInconnus = [];

  if (restants.length > 0 && maxInconnus > 0) {
    const objectifInconnus = nombreVoix ? Math.min(maxInconnus, restants.length) : null;
    centresInconnus = formerCentres(elements, restants, objectifInconnus, maxInconnus);
  }

  // 3) Passe finale sur l'ensemble [profils présents, inconnus] avec profils ancrés
  const nbProfils = centresProfilsPresents.length;
  const tousCentres = [...centresProfilsPresents, ...centresInconnus];
  const { etiquettes } = affinerAttribution(elements, fiables, tousCentres, {
    nbAncres: nbProfils,
    poidsAncre: 25,
    centresAncres: centresProfilsPresents,
  });

  // 4) Renumérotation par ordre d'apparition en conservant les noms des profils
  const nomsSource = [
    ...profilsPresents.map((p) => p.nom),
    ...centresInconnus.map((_, k) => `Intervenant ${nbProfils + k + 1}`),
  ];
  const correspondance = new Map();
  const noms = [];
  let compteurInconnu = 1;

  const etiquettesFinales = etiquettes.map((e) => {
    if (e < 0) return e;
    if (!correspondance.has(e)) {
      const nouvelId = correspondance.size;
      correspondance.set(e, nouvelId);
      if (e < nbProfils) {
        noms.push(nomsSource[e]);
      } else {
        // Numérotation lisible pour les voix sans profil (« Intervenant 1, 2… » sans trous)
        while (noms.includes(`Intervenant ${compteurInconnu}`)) compteurInconnu++;
        noms.push(`Intervenant ${compteurInconnu}`);
        compteurInconnu++;
      }
    }
    return correspondance.get(e);
  });

  return { etiquettes: etiquettesFinales, noms };
}

// Forme les centres de groupes par regroupement hiérarchique agglomératif
function formerCentres(elements, indicesFiables, nombreVoix, plafond = VOIX_MAX) {
  const echantillon =
    indicesFiables.length > TAILLE_MAX_DIRECTE
      ? echantillonnerStratifie(elements, indicesFiables, TAILLE_MAX_DIRECTE)
      : indicesFiables;

  let groupes = echantillon.map((i) => {
    const e = elements[i];
    const p = poidsElement(e);
    return {
      somme: multiplier(normaliser(e.empreinte), p),
      duree: e.duree,
      fenetres: e.fenetre !== undefined ? new Set([e.fenetre]) : null,
      actif: true,
    };
  });

  const objectif = nombreVoix ? Math.min(nombreVoix, plafond) : null;
  fusionnerJusqua(groupes, (nbActifs, distanceMin) => {
    if (objectif) return nbActifs > objectif;
    return nbActifs > plafond || distanceMin < SEUIL_AUTOMATIQUE;
  });
  groupes = groupes.filter((g) => g.actif);

  // Mode automatique : écarter un micro-groupe bruit/rire (< 2,5 s et < 4 % de la parole)
  if (!objectif && groupes.length > 1) {
    const paroleTotale = groupes.reduce((s, g) => s + g.duree, 0);
    const petit = (g) => g.duree < 2.5 && g.duree < 0.04 * paroleTotale;
    const grands = groupes.filter((g) => !petit(g));
    if (grands.length > 0) groupes = grands;
  }

  return groupes.map((g) => normaliser(g.somme));
}

// Deux passes d'attribution exclusive par fenêtre + recalcul des centres normalisés
function affinerAttribution(
  elements,
  fiables,
  centresInitiaux,
  { nbAncres = 0, poidsAncre = 0, centresAncres = [] } = {}
) {
  let centres = centresInitiaux.map((c) => normaliser(c));
  let etiquettes = elements.map(() => -1);

  for (let passage = 0; passage < 2; passage++) {
    etiquettes = assignerParFenetre(elements, centres);
    if (fiables.length === 0) continue;

    const sommes = centres.map((c, idx) =>
      idx < nbAncres && centresAncres[idx]
        ? multiplier(centresAncres[idx], poidsAncre)
        : new Float32Array(c.length)
    );
    const poidsGroupes = centres.map((_, idx) => (idx < nbAncres ? poidsAncre : 0));

    for (const i of fiables) {
      const g = etiquettes[i];
      if (g < 0) continue;
      const p = poidsElement(elements[i]);
      const v = normaliser(elements[i].empreinte);
      for (let k = 0; k < v.length; k++) sommes[g][k] += v[k] * p;
      poidsGroupes[g] += p;
    }

    centres = centres.map((c, g) => (poidsGroupes[g] > 0 ? normaliser(sommes[g]) : c));
  }

  etiquettes = assignerParFenetre(elements, centres);
  return { etiquettes, centres };
}

// Attribue chaque élément à un centre en imposant qu'à l'intérieur d'une même fenêtre,
// des voix détectées ensemble reçoivent des numéros distincts (attribution injective).
function assignerParFenetre(elements, centres) {
  const etiquettes = new Array(elements.length).fill(-1);
  if (centres.length === 0) return etiquettes;

  const sansFenetre = [];
  const parFenetre = new Map();

  for (let i = 0; i < elements.length; i++) {
    const e = elements[i];
    if (!e.empreinte) continue;
    if (e.fenetre === undefined) {
      sansFenetre.push(i);
    } else {
      if (!parFenetre.has(e.fenetre)) parFenetre.set(e.fenetre, []);
      parFenetre.get(e.fenetre).push(i);
    }
  }

  for (const i of sansFenetre) {
    etiquettes[i] = indexPlusProche(normaliser(elements[i].empreinte), centres);
  }

  for (const indices of parFenetre.values()) {
    const m = indices.length;
    const K = centres.length;
    if (m === 1 || K <= 1) {
      for (const i of indices) etiquettes[i] = indexPlusProche(normaliser(elements[i].empreinte), centres);
      continue;
    }

    // Matrice des distances m × K
    const dists = indices.map((i) => {
      const v = normaliser(elements[i].empreinte);
      return centres.map((c) => distanceCosinus(v, c));
    });

    if (m <= K && m <= 3) {
      // Affectation injective optimale (minimise la somme des distances cosinus)
      const meilleure = meilleureAffectationInjective(dists, K);
      for (let r = 0; r < m; r++) etiquettes[indices[r]] = meilleure[r];
    } else {
      // Plus de voix locales que de centres connus (rare) : on affecte d'abord les K plus sûres
      for (let r = 0; r < m; r++) {
        let best = 0;
        for (let c = 1; c < K; c++) if (dists[r][c] < dists[r][best]) best = c;
        etiquettes[indices[r]] = best;
      }
    }
  }

  return etiquettes;
}

// Teste toutes les affectations injectives pour 2 ou 3 éléments parmi K centres
function meilleureAffectationInjective(dists, K) {
  const m = dists.length;
  let meilleurCout = Infinity;
  let meilleurChoix = new Array(m).fill(0);

  if (m === 2) {
    for (let a = 0; a < K; a++) {
      for (let b = 0; b < K; b++) {
        if (b === a) continue;
        const cout = dists[0][a] + dists[1][b];
        if (cout < meilleurCout) {
          meilleurCout = cout;
          meilleurChoix = [a, b];
        }
      }
    }
  } else if (m === 3) {
    for (let a = 0; a < K; a++) {
      for (let b = 0; b < K; b++) {
        if (b === a) continue;
        for (let c = 0; c < K; c++) {
          if (c === a || c === b) continue;
          const cout = dists[0][a] + dists[1][b] + dists[2][c];
          if (cout < meilleurCout) {
            meilleurCout = cout;
            meilleurChoix = [a, b, c];
          }
        }
      }
    }
  }
  return meilleurChoix;
}

// Regroupement hiérarchique agglomératif par centroïdes normalisés et distance cosinus
function fusionnerJusqua(groupes, continuer) {
  const n = groupes.length;
  const centres = groupes.map((g) => normaliser(g.somme));
  const voisin = new Int32Array(n).fill(-1);
  const distanceVoisin = new Float64Array(n).fill(Infinity);

  const distanceGroupes = (i, j) => {
    let d = distanceCosinus(centres[i], centres[j]);
    if (groupes[i].fenetres && groupes[j].fenetres) {
      const minTaille = Math.min(groupes[i].fenetres.size, groupes[j].fenetres.size);
      if (minTaille > 0) {
        let communes = 0;
        const [petit, grand] =
          groupes[i].fenetres.size <= groupes[j].fenetres.size
            ? [groupes[i].fenetres, groupes[j].fenetres]
            : [groupes[j].fenetres, groupes[i].fenetres];
        for (const f of petit) if (grand.has(f)) communes++;
        if (communes / minTaille > 0.2) d += 0.25;
      }
    }
    return d;
  };

  const recalculerVoisin = (i) => {
    voisin[i] = -1;
    distanceVoisin[i] = Infinity;
    for (let k = 0; k < n; k++) {
      if (k === i || !groupes[k].actif) continue;
      const d = distanceGroupes(i, k);
      if (d < distanceVoisin[i]) {
        distanceVoisin[i] = d;
        voisin[i] = k;
      }
    }
  };
  for (let i = 0; i < n; i++) recalculerVoisin(i);

  let nbActifs = n;
  while (nbActifs > 1) {
    let a = -1;
    for (let i = 0; i < n; i++) {
      if (groupes[i].actif && (a === -1 || distanceVoisin[i] < distanceVoisin[a])) a = i;
    }
    const b = voisin[a];
    if (b === -1 || !continuer(nbActifs, distanceVoisin[a])) break;

    // Fusion de b dans a (somme pondérée, puis re-normalisation du centre)
    groupes[a].somme = ajouter(groupes[a].somme, groupes[b].somme);
    groupes[a].duree += groupes[b].duree;
    if (groupes[a].fenetres && groupes[b].fenetres) {
      for (const f of groupes[b].fenetres) groupes[a].fenetres.add(f);
    }
    groupes[b].actif = false;
    nbActifs -= 1;
    centres[a] = normaliser(groupes[a].somme);

    for (let k = 0; k < n; k++) {
      if (!groupes[k].actif || k === a) continue;
      const d = distanceGroupes(k, a);
      if (d < distanceVoisin[k]) {
        distanceVoisin[k] = d;
        voisin[k] = a;
      } else if (voisin[k] === a || voisin[k] === b) {
        recalculerVoisin(k);
      }
    }
    recalculerVoisin(a);
  }
}

// Échantillonnage stratifié sur toute la durée : prend les passages les plus longs
// dans chaque tranche temporelle pour ne pas manquer un joueur discret sur 3 h.
function echantillonnerStratifie(elements, indices, combien) {
  const nbTranches = Math.min(70, combien);
  const parTranche = Math.ceil(combien / nbTranches);
  const choisis = [];
  const tailleTranche = indices.length / nbTranches;

  for (let t = 0; t < nbTranches; t++) {
    const d = Math.floor(t * tailleTranche);
    const f = Math.min(indices.length, Math.floor((t + 1) * tailleTranche));
    const candidats = indices.slice(d, f).sort((a, b) => elements[b].duree - elements[a].duree);
    choisis.push(...candidats.slice(0, parTranche));
  }
  return choisis.slice(0, combien);
}

// Renumérote les groupes dans l'ordre où ils apparaissent (0 = premier à parler)
function renumeroterParApparition(etiquettes) {
  const correspondance = new Map();
  return etiquettes.map((e) => {
    if (e < 0) return e;
    if (!correspondance.has(e)) correspondance.set(e, correspondance.size);
    return correspondance.get(e);
  });
}

function poidsElement(e) {
  const duree = Math.max(0.4, Math.min(5, e.duree || 1));
  const conf = e.confiance ?? 1;
  return duree * (0.5 + 0.5 * conf);
}

// --- Calculs vectoriels sur la sphère unité ---

function normaliser(v) {
  let norme = 0;
  for (let i = 0; i < v.length; i++) norme += v[i] * v[i];
  norme = Math.sqrt(norme) || 1;
  const r = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) r[i] = v[i] / norme;
  return r;
}

function multiplier(v, facteur) {
  const r = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) r[i] = v[i] * facteur;
  return r;
}

function ajouter(a, b) {
  const r = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) r[i] = a[i] + b[i];
  return r;
}

function distanceCosinus(a, b) {
  let produit = 0;
  for (let i = 0; i < a.length; i++) produit += a[i] * b[i];
  return Math.max(0, Math.min(2, 1 - produit));
}

function indexPlusProche(vecteur, centres) {
  let meilleur = 0;
  let dMin = Infinity;
  for (let i = 0; i < centres.length; i++) {
    const d = distanceCosinus(vecteur, centres[i]);
    if (d < dMin) {
      dMin = d;
      meilleur = i;
    }
  }
  return meilleur;
}
