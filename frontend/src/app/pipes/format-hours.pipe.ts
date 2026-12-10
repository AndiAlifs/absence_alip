import { Pipe, PipeTransform } from '@angular/core';

@Pipe({
  name: 'formatHours',
  standalone: true
})
export class FormatHoursPipe implements PipeTransform {
  transform(value: number | string | null | undefined): string {
    if (value === null || value === undefined || value === '') return '-';
    
    const numValue = typeof value === 'string' ? parseFloat(value) : value;
    if (isNaN(numValue)) return '-';

    const hours = Math.floor(numValue);
    const minutes = Math.round((numValue - hours) * 60);

    if (hours === 0 && minutes === 0) return '0 menit';
    if (hours === 0) return `${minutes} menit`;
    if (minutes === 0) return `${hours} jam`;
    
    return `${hours} jam ${minutes} menit`;
  }
}
