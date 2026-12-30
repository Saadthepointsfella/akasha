from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from akasha_repository_path_v1 import python_module_name  # noqa: E402


class ImportRoots(unittest.TestCase):
    def repo(self, files: dict[str, str]) -> Path:
        temp = tempfile.TemporaryDirectory(prefix="akasha-roots-")
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        for relative, text in files.items():
            (root / relative).parent.mkdir(parents=True, exist_ok=True)
            (root / relative).write_text(text, encoding="utf-8")
        return root

    def test_src_layout_namespace_package(self):
        root = self.repo({"src/ns/pkg/mod.py": "", "src/ns/pkg/__init__.py": ""})
        self.assertEqual(python_module_name(root, "src/ns/pkg/mod.py"), "ns.pkg.mod")
        self.assertEqual(python_module_name(root, "src/ns/pkg/__init__.py"), "ns.pkg")

    def test_flat_src_module(self):
        root = self.repo({"src/six.py": ""})
        self.assertEqual(python_module_name(root, "src/six.py"), "six")

    def test_src_that_is_a_package_is_not_a_root(self):
        root = self.repo({"src/__init__.py": "", "src/app.py": ""})
        self.assertEqual(python_module_name(root, "src/app.py"), "src.app")

    def test_setuptools_package_dir_maps_a_package_to_a_directory(self):
        root = self.repo({
            "pyproject.toml": '[tool.setuptools]\npackage-dir = {"mypkg" = "code"}\n',
            "code/__init__.py": "", "code/mod.py": "",
        })
        self.assertEqual(python_module_name(root, "code/mod.py"), "mypkg.mod")
        self.assertEqual(python_module_name(root, "code/__init__.py"), "mypkg")

    def test_setup_cfg_package_dir_root(self):
        root = self.repo({"setup.cfg": "[options]\npackage_dir =\n    =lib\n", "lib/ns/mod.py": ""})
        self.assertEqual(python_module_name(root, "lib/ns/mod.py"), "ns.mod")

    def test_setup_py_literal_package_dir(self):
        root = self.repo({"setup.py": "from setuptools import setup\nsetup(name='x', package_dir={'': 'python'})\n", "python/tool/run.py": ""})
        self.assertEqual(python_module_name(root, "python/tool/run.py"), "tool.run")

    def test_find_where_hatch_poetry_and_pdm_roots(self):
        cases = {
            '[tool.setuptools.packages.find]\nwhere = ["lib"]\n': "lib",
            '[tool.hatch.build.targets.wheel]\npackages = ["lib/pkg"]\n': "lib",
            '[tool.hatch.build.targets.wheel]\nsources = ["lib"]\n': "lib",
            '[tool.poetry]\npackages = [{include = "pkg", from = "lib"}]\n': "lib",
            '[tool.pdm.build]\npackage-dir = "lib"\n': "lib",
        }
        for config, _root in cases.items():
            root = self.repo({"pyproject.toml": config, "lib/pkg/__init__.py": "", "lib/pkg/mod.py": ""})
            self.assertEqual(python_module_name(root, "lib/pkg/mod.py"), "pkg.mod", config)

    def test_flit_module_under_src(self):
        root = self.repo({"pyproject.toml": '[tool.flit.module]\nname = "pkg"\n', "src/pkg/__init__.py": "", "src/pkg/mod.py": ""})
        self.assertEqual(python_module_name(root, "src/pkg/mod.py"), "pkg.mod")

    def test_pytest_pythonpath_root(self):
        for name, text in {
            "pytest.ini": "[pytest]\npythonpath = tests/helpers\n",
            "pyproject.toml": '[tool.pytest.ini_options]\npythonpath = ["tests/helpers"]\n',
            "setup.cfg": "[tool:pytest]\npythonpath = tests/helpers\n",
        }.items():
            root = self.repo({name: text, "tests/helpers/util.py": "", "tests/test_x.py": ""})
            self.assertEqual(python_module_name(root, "tests/helpers/util.py"), "util", name)
            self.assertEqual(python_module_name(root, "tests/test_x.py"), "tests.test_x", name)

    def test_repository_root_without_configuration(self):
        root = self.repo({"lib/pkg/__init__.py": "", "lib/pkg/mod.py": "", "tool.py": ""})
        self.assertEqual(python_module_name(root, "lib/pkg/mod.py"), "lib.pkg.mod")
        self.assertEqual(python_module_name(root, "tool.py"), "tool")


if __name__ == "__main__":
    unittest.main(verbosity=2)
