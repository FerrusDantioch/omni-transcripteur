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
