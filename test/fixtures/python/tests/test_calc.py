import pytest
from calc.core import Till, add, subtract


def test_add_zero():
    assert add(0, 0) == 0


def test_subtract():
    assert subtract(5, 3) == 2


def test_take_too_much():
    with pytest.raises(ValueError):
        Till(1).take(2)
