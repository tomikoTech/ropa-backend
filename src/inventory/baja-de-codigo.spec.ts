import { cuantoBajaLaExistencia } from './baja-de-codigo';

describe('cuantoBajaLaExistencia', () => {
  it('un par con códigos y existencia cuadrados baja 1', () => {
    expect(
      cuantoBajaLaExistencia({ delCodigo: 1, existencia: 5, enCodigos: 5 }),
    ).toBe(1);
  });

  it('una caja de 24 cuadrada baja 24', () => {
    expect(
      cuantoBajaLaExistencia({ delCodigo: 24, existencia: 24, enCodigos: 24 }),
    ).toBe(24);
  });

  it('el código de más (AMAWAD: 25 códigos, 24 pares) no baja la existencia', () => {
    expect(
      cuantoBajaLaExistencia({ delCodigo: 1, existencia: 24, enCodigos: 25 }),
    ).toBe(0);
  });

  it('una caja con un código de más solo baja lo que la existencia cubre', () => {
    // 24 de la caja + 1 fantasma = 25 códigos, existencia 24: dar de baja la
    // caja deja la existencia en 0, no en -1.
    expect(
      cuantoBajaLaExistencia({ delCodigo: 24, existencia: 24, enCodigos: 25 }),
    ).toBe(23);
  });

  it('existencia sin etiqueta no se toca: se resta solo lo del código', () => {
    expect(
      cuantoBajaLaExistencia({ delCodigo: 1, existencia: 10, enCodigos: 4 }),
    ).toBe(1);
  });

  it('nunca deja la existencia negativa', () => {
    expect(
      cuantoBajaLaExistencia({ delCodigo: 3, existencia: 1, enCodigos: 1 }),
    ).toBe(1);
    expect(
      cuantoBajaLaExistencia({ delCodigo: 1, existencia: 0, enCodigos: 1 }),
    ).toBe(0);
  });
});
