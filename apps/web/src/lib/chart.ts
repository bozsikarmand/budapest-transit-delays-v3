// Chart.js sötét, minimális alapbeállítás – minden oldal ugyanazt használja.
import { Chart, LineController, LineElement, PointElement, LinearScale, CategoryScale, Tooltip, Filler } from 'chart.js';

Chart.register(LineController, LineElement, PointElement, LinearScale, CategoryScale, Tooltip, Filler);

export const darkOpts = {
  responsive: true,
  maintainAspectRatio: false,
  plugins: {
    legend: { display: false },
    tooltip: {
      backgroundColor: '#161b22',
      borderColor: '#30363d',
      borderWidth: 1,
      titleColor: '#e6edf3',
      bodyColor: '#8b949e',
    },
  },
  scales: {
    x: { ticks: { color: '#8b949e', maxTicksLimit: 12 }, grid: { color: '#21262d' } },
    y: { ticks: { color: '#8b949e' }, grid: { color: '#21262d' } },
  },
};

export function lineDataset(label: string, color: string, fill = false) {
  return {
    label,
    borderColor: color,
    backgroundColor: fill ? `${color}33` : color,
    borderWidth: 2,
    pointRadius: 0,
    pointHitRadius: 8,
    tension: 0.25,
    fill,
  };
}

export { Chart };
