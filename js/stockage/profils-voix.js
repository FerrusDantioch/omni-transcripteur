// ==========================================================
// Sauvegarde locale des profils vocaux (« Tour de table »).
// Chaque profil garde le nom du joueur/personnage, la durée de
// l'extrait utilisé et son empreinte vocale (256 nombres).
// Tout reste dans IndexedDB sur l'appareil de l'utilisateur.
// ==========================================================

import { ouvrirBase, attendre, finDeTransaction, TIROIR_PROFILS_VOIX } from "./base-de-donnees.js";

/**
 * Liste tous les profils enregistrés (du plus ancien au plus récent).
 * @returns {Promise<Array<{id:number, nom:string, duree:number, empreinte:number[], actif:boolean, creeLe:number}>>}
 */
export async function listerProfils() {
  const base = await ouvrirBase();
  const tx = base.transaction(TIROIR_PROFILS_VOIX, "readonly");
  const liste = await attendre(tx.objectStore(TIROIR_PROFILS_VOIX).getAll());
  return liste.sort((a, b) => (a.creeLe ?? 0) - (b.creeLe ?? 0));
}

/**
 * Enregistre un nouveau profil vocal et renvoie la fiche avec son id.
 * @param {{nom:string, duree:number, empreinte:Float32Array|number[]}} donnees
 */
export async function ajouterProfil({ nom, duree, empreinte }) {
  const base = await ouvrirBase();
  const tx = base.transaction(TIROIR_PROFILS_VOIX, "readwrite");
  const fiche = {
    nom: String(nom || "Joueur").trim().slice(0, 40) || "Joueur",
    duree: Number(duree) || 0,
    empreinte: Array.from(empreinte),
    actif: true,
    creeLe: Date.now(),
  };
  const id = await attendre(tx.objectStore(TIROIR_PROFILS_VOIX).add(fiche));
  await finDeTransaction(tx);
  return { ...fiche, id };
}

/**
 * Met à jour un profil existant (nom, actif…).
 * @param {object} profil
 */
export async function mettreAJourProfil(profil) {
  const base = await ouvrirBase();
  const tx = base.transaction(TIROIR_PROFILS_VOIX, "readwrite");
  await attendre(tx.objectStore(TIROIR_PROFILS_VOIX).put(profil));
  await finDeTransaction(tx);
}

/**
 * Supprime un profil par son identifiant.
 * @param {number} id
 */
export async function supprimerProfil(id) {
  const base = await ouvrirBase();
  const tx = base.transaction(TIROIR_PROFILS_VOIX, "readwrite");
  await attendre(tx.objectStore(TIROIR_PROFILS_VOIX).delete(id));
  await finDeTransaction(tx);
}

/**
 * Fusionne deux empreintes vocales par moyenne pondérée selon la durée
 * de parole de chaque extrait, puis re-normalise sur la sphère unité.
 * @param {Float32Array|number[]} e1
 * @param {number} duree1
 * @param {Float32Array|number[]} e2
 * @param {number} duree2
 * @returns {Float32Array}
 */
export function fusionnerEmpreintes(e1, duree1, e2, duree2) {
  const n1 = normaliser(e1);
  const n2 = normaliser(e2);
  const w1 = Math.max(1, Math.min(60, Number(duree1) || 1));
  const w2 = Math.max(1, Math.min(20, Number(duree2) || 1));
  const somme = new Float32Array(n1.length);
  for (let i = 0; i < somme.length; i++) {
    somme[i] = n1[i] * w1 + n2[i] * w2;
  }
  return normaliser(somme);
}

/**
 * Crée un profil vocal ou enrichit le profil existant portant le même nom.
 * @param {{nom:string, duree:number, empreinte:Float32Array|number[]}} donnees
 * @returns {Promise<{profil: object, enrichi: boolean}>}
 */
export async function enregistrerOuEnrichirProfil({ nom, duree, empreinte }) {
  const nomPropre = String(nom || "Joueur").trim().slice(0, 40) || "Joueur";
  const existants = await listerProfils();
  const existant = existants.find((p) => p.nom.toLowerCase() === nomPropre.toLowerCase());

  if (existant) {
    const nouvelleEmpreinte = fusionnerEmpreintes(existant.empreinte, existant.duree, empreinte, duree);
    const maj = {
      ...existant,
      empreinte: Array.from(nouvelleEmpreinte),
      duree: Math.min(120, (Number(existant.duree) || 0) + (Number(duree) || 0)),
      actif: true,
    };
    await mettreAJourProfil(maj);
    return { profil: maj, enrichi: true };
  }

  const profil = await ajouterProfil({ nom: nomPropre, duree, empreinte });
  return { profil, enrichi: false };
}

function normaliser(v) {
  let norme = 0;
  for (let i = 0; i < v.length; i++) norme += v[i] * v[i];
  norme = Math.sqrt(norme) || 1;
  const r = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) r[i] = v[i] / norme;
  return r;
}
