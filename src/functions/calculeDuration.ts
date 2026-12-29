export function calculDuration(startDate: string, endDate: string) {
    // Convertir les dates en format ISO pour éviter les erreurs liées au format local
    const start = new Date(startDate.split('/').reverse().join('-'));
    const end = new Date(endDate.split('/').reverse().join('-'));
    
    // Calculer la différence en millisecondes
    const differenceInMilliseconds = end.getTime() - start.getTime();
    
    // Convertir les millisecondes en jours
    const differenceInDays = differenceInMilliseconds / (1000 * 60 * 60 * 24);
    
    return differenceInDays;
  }
  
  

