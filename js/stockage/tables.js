// ==========================================================
// Préréglages « Tables / Campagnes » (enregistrés dans localStorage).
// Permet de basculer en un clic entre plusieurs contextes
// (ex. « Campagne JDR du vendredi », « Réunion d'équipe ») :
// lexique, corrections automatiques, nombre de voix et profils actifs.
// ==========================================================

const CLE_TABLES = "transcriptor-tables";

function lireBrut() {
  try {
    const brut = JSON.parse(localStorage.getItem(CLE_TABLES));
    return Array.isArray(brut) ? brut : [];
  } catch {
    return [];
  }
}

function ecrireBrut(liste) {
  try {
    localStorage.setItem(CLE_TABLES, JSON.stringify(liste));
  } catch {
    // Stockage indisponible (navigation privée…)
  }
}

export function normaliserTable(brut) {
  if (!brut || typeof brut !== "object") return null;
  const nom = String(brut.nom || "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!nom) return null;
  return {
    id:
      typeof brut.id === "string" && brut.id.trim()
        ? brut.id.trim()
        : `table-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    nom,
    lexique: typeof brut.lexique === "string" ? brut.lexique.slice(0, 300) : "",
    correctionsAuto: typeof brut.correctionsAuto === "string" ? brut.correctionsAuto.slice(0, 2000) : "",
    nombreVoix: ["auto", "2", "3", "4", "5", "6", "7", "8"].includes(brut.nombreVoix) ? brut.nombreVoix : "auto",
    nombreAutres: ["auto", "1", "2", "3", "4", "5", "6", "7", "8"].includes(brut.nombreAutres)
      ? brut.nombreAutres
      : "auto",
    profilsIds: Array.isArray(brut.profilsIds) ? brut.profilsIds.filter((id) => Number.isInteger(id)) : [],
  };
}

export function listerTables() {
  return lireBrut().map(normaliserTable).filter(Boolean);
}

export function sauvegarderTable(donnees) {
  const propre = normaliserTable(donnees);
  if (!propre) return null;
  const liste = listerTables();
  const idx = liste.findIndex((t) => t.id === propre.id);
  if (idx >= 0) liste[idx] = propre;
  else liste.push(propre);
  ecrireBrut(liste);
  return propre;
}

export function supprimerTable(id) {
  const liste = listerTables().filter((t) => t.id !== id);
  ecrireBrut(liste);
  return liste;
}
